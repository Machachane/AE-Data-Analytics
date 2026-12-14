import { gunzip } from "node:zlib";
import { promisify } from "node:util";
import {
  GetAirlineFinancialAnalyticsQueryParams, GetAirlineFinancialRatiosQueryParams,
  GetAirlineFinancialRecordsQueryParams,
  type AirlineFinancialOptions, type AirlineFinancialDashboard, type AirlineFinancialAnalytics, type AirlineFinancialRatioStatement, type AirlineFinancialRatios, type AirlineFinancialRecord,
  type AirlineFinancialRecords, type AirlineFinancialStatement, type AirlineStatementChoice,
} from "@workspace/api-zod";
import { pool } from "@workspace/db";
import { activeAnalyticsRelease, dimensionId, dimensionIndexMaps, metadataDimensions, releaseMetadata } from "./analytics-data";
import { calculateFinancialRatios, type SourceFinancialStatement } from "./airline-financial-ratios";
import { buildFinancialAnalytics, matchesFinancialAnalyticsSelection } from "./airline-financial-analytics";
import { ObjectStorageService } from "./objectStorage";

type Query = Partial<ReturnType<typeof GetAirlineFinancialRecordsQueryParams.parse>>;
type Row = (number | null)[];
interface Snapshot { version: number; source: string; sheet: string; dimensions: string[][]; rows: Row[]; notes: string[] }
interface State { s: Snapshot; choices: AirlineStatementChoice[]; groups: number[][]; options: AirlineFinancialOptions }
const unzip = promisify(gunzip);
const ci = (s: string) => s.trim().replace(/\s+/g, " ").toLowerCase();
const collator = new Intl.Collator("en", { sensitivity: "base", numeric: true });
const compare = (a: string, b: string) => collator.compare(a, b);
let loading: Promise<State> | undefined;
let activeLoading: { id: number; promise: Promise<State> } | undefined;
export class FinancialQueryError extends Error {}
const text = (s: Snapshot, r: Row, col: number) => s.dimensions[col][r[col] as number];
const balanceOrder = [
  "Total Assets", "Total Non-Current Assets", "Property, Plant and Equipment", "Other Non-Current Assets",
  "Total Current Assets", "Cash & Liquid Investments", "Trade Receivables", "Other Current Assets",
  "Total Liabilities", "Total Non-Current Liabilities", "Long Term Debt & Lease Liabilities",
  "Other-Non Current Liabilities", "Total Current Liabilities", "Short Term Debt", "Trade Payables",
  "Forward Sales & Deferred Revenue", "Other Current Liabilities", "Total Equity", "Share Capital",
  "Retained Earnings & Reserves",
];
const profitOrder = [
  "Total Revenue", "Passenger Revenue", "Cargo Revenue", "Other / Unclassified Revenue", "Staff Costs",
  "Fuel Costs", "Lease Rents", "Depreciation & Amortisation", "Other Operating Costs", "Operating Profit/(Loss)",
  "Non-Operating Items", "EBIT", "Net Interest", "Other Finance items",
  "Discontinued Operations & Extraordinary Items", "Profit / Loss Before Tax", "Tax", "Profit / Loss After Tax",
];
async function state(): Promise<State> {
  const release = await activeAnalyticsRelease("airline-financials");
  if (release) {
    if (activeLoading?.id !== release.id) {
      filteredCache.clear();
      windows.clear();
      activeLoading = { id: release.id, promise: (async () => {
        const metadata = releaseMetadata<{ version: number; dimensions: string[][]; notes?: string[] }>(release);
        const dimensions = metadataDimensions(metadata, 14);
        const indexes = dimensionIndexMaps(dimensions);
        const result = await pool.query<unknown[]>({
          text: `SELECT metric, category, airline, financial_year, reporting_period, fiscal_year_end,
                        currency, status, reporting_scope, ifrs_adoption, in_administration,
                        source_date::text, metric_id, category_id, amount, source_excel_row
                 FROM airline_financial_metrics
                 WHERE import_id = $1
                 ORDER BY source_ordinal ASC`,
          values: [release.id],
          rowMode: "array",
        });
        const s: Snapshot = {
          version: metadata.version, source: release.sourceName, sheet: release.sourceSheet ?? "",
          dimensions, notes: metadata.notes ?? [],
          rows: result.rows.map((row) => [
            dimensionId(indexes, 0, row[0] as string), dimensionId(indexes, 1, row[1] as string),
            dimensionId(indexes, 2, row[2] as string), dimensionId(indexes, 3, row[3] as string),
            dimensionId(indexes, 4, row[4] as string), dimensionId(indexes, 5, row[5] as string),
            dimensionId(indexes, 6, row[6] as string), dimensionId(indexes, 7, row[7] as string),
            dimensionId(indexes, 8, row[8] as string), dimensionId(indexes, 9, row[9] as string),
            dimensionId(indexes, 10, row[10] as string), dimensionId(indexes, 11, (row[11] as string | null) ?? ""),
            dimensionId(indexes, 12, row[12] as string), dimensionId(indexes, 13, row[13] as string),
            row[14] as number | null, row[15] as number,
          ]),
        };
        return buildState(s);
      })().catch((error) => { if (activeLoading?.id === release.id) activeLoading = undefined; throw error; }) };
    }
    return activeLoading.promise;
  }
  if (!loading) loading = (async () => {
    const file = await new ObjectStorageService().getObjectEntityFile("/objects/analytics/airline-financials.json.gz");
    const [bytes] = await file.download();
    const s = JSON.parse((await unzip(bytes)).toString("utf8")) as Snapshot;
    if (s.version !== 1 || s.sheet !== "TIRALIS_AIRLINE_FINANCIAL" || s.dimensions?.length !== 14 || !s.rows?.length ||
        !Array.isArray(s.notes) || s.notes.some(n => typeof n !== "string") ||
        s.dimensions.some(d => !Array.isArray(d) || d.some(v => typeof v !== "string")) ||
        s.rows.some(r => r.length !== 16 || r.some((v, i) => i < 14
          ? typeof v !== "number" || !Number.isInteger(v) || v < 0 || v >= s.dimensions[i].length
          : i === 14 ? v !== null && (typeof v !== "number" || !Number.isFinite(v))
            : typeof v !== "number" || !Number.isInteger(v) || v < 2))) {
      throw new Error("Invalid airline financial snapshot");
    }
    return buildState(s);
  })().catch(e => { loading = undefined; throw e; });
  return loading;
}

function buildState(s: Snapshot): State {
  const choices: AirlineStatementChoice[] = [], groups: number[][] = [], lookup = new Map<string, number>();
  const category = new Map<number, string>();
  for (let i = 0; i < s.rows.length; i++) {
    const r = s.rows[i];
    const key = [r[2], r[3], r[4], r[5], r[6], r[7], r[8], r[9], r[10]].join("/");
    let id = lookup.get(key);
    if (id === undefined) {
      id = choices.length; lookup.set(key, id); groups.push([]);
      choices.push({ id, airline: text(s, r, 2), financialYear: text(s, r, 3), period: text(s, r, 4),
        fiscalYearEnd: text(s, r, 5), currency: text(s, r, 6), status: text(s, r, 7), scope: text(s, r, 8),
        ifrs: text(s, r, 9), inAdministration: text(s, r, 10), rows: 0 });
    }
    groups[id].push(i); choices[id].rows++;
    const mid = r[0] as number, cat = text(s, r, 1);
    if (category.has(mid) && category.get(mid) !== cat) throw new Error("Metric belongs to multiple financial categories");
    category.set(mid, cat);
  }
  const sorted = (col: number) => [...s.dimensions[col]].filter(Boolean).sort(compare);
  const options: AirlineFinancialOptions = {
    source: s.source, sheet: s.sheet, sourceRows: s.rows.length, sourceDate: sorted(11).join(", "), defaultPeriod: "Yr",
    airlines: sorted(2), financialYears: sorted(3), periods: sorted(4),
    metrics: s.dimensions[0].map((name, id) => ({ id, name, category: category.get(id) ?? "" }))
      .sort((a, b) => compare(a.category, b.category) || compare(a.name, b.name)),
    statements: [...choices].sort((a, b) => compare(a.airline, b.airline) || compare(b.financialYear, a.financialYear) ||
      compare(a.period, b.period) || compare(a.scope, b.scope) || compare(a.fiscalYearEnd, b.fiscalYearEnd)),
    notes: s.notes,
  };
  return { s, choices, groups, options };
}
export async function financialOptions(): Promise<AirlineFinancialOptions> { return (await state()).options; }
export async function financialSnapshotForSummary() { return (await state()).s; }
const filters = { airline: 2, financialYear: 3, period: 4 } as const;
interface Filtered { indexes: number[]; summary: AirlineFinancialDashboard }
const filteredCache = new Map<string, Filtered>();
const windows = new Map<string, number[]>();
function boundedSet<T>(map: Map<string, T>, key: string, v: T, max: number) {
  if (map.size >= max) map.delete(map.keys().next().value!);
  map.set(key, v);
}
function metricIds(q: Query, s: Snapshot): number[] {
  if (!q.metricIds) return [];
  if (!/^\d+(,\d+)*$/.test(q.metricIds)) throw new FinancialQueryError("Metric IDs must be comma-separated nonnegative integers");
  const ids = [...new Set(q.metricIds.split(",").map(Number))].sort((a, b) => a - b);
  if (ids.some(id => !Number.isSafeInteger(id) || id >= s.dimensions[0].length)) throw new FinancialQueryError("Unknown metric ID");
  return ids;
}
function filtered(st: State, q: Query): Filtered {
  const { s } = st, ids = metricIds(q, s), selected = new Set(ids);
  const tests = Object.entries(filters).flatMap(([field, col]) => {
    const v = q[field as keyof typeof filters];
    if (!v) return [];
    return [{ col, id: s.dimensions[col].findIndex(x => ci(x) === ci(v)) }];
  });
  const key = JSON.stringify([tests, ids]);
  const hit = filteredCache.get(key);
  if (hit) return hit;
  const indexes: number[] = [], airlines = new Set<string>(), years = new Set<string>(), periods = new Set<string>();
  const totals = new Map<number, { sum: number; reported: number; rows: number }>();
  for (let i = 0; i < s.rows.length; i++) {
    const r = s.rows[i], mid = r[0] as number;
    if (tests.some(t => r[t.col] !== t.id) || (ids.length && !selected.has(mid))) continue;
    indexes.push(i); airlines.add(text(s, r, 2)); years.add(text(s, r, 3)); periods.add(text(s, r, 4));
    if (ids.length) {
      const t = totals.get(mid) ?? { sum: 0, reported: 0, rows: 0 };
      t.rows++;
      if (r[14] !== null) { t.sum += r[14]; t.reported++; }
      totals.set(mid, t);
    }
  }
  const first = (set: Set<string>) => [...set].sort(compare)[0] ?? "";
  const summary: AirlineFinancialDashboard = {
    rows: indexes.length, airlineCount: airlines.size, yearCount: years.size, periodCount: periods.size,
    firstAirline: first(airlines), firstFinancialYear: first(years), firstPeriod: first(periods),
    metricTotals: st.options.metrics.filter(m => selected.has(m.id) && totals.has(m.id)).map(m => {
      const t = totals.get(m.id)!;
      return { id: m.id, metric: m.name, category: m.category, amount: t.reported ? t.sum : null, rows: t.rows };
    }),
  };
  const result = { indexes, summary };
  boundedSet(filteredCache, key, result, 16);
  return result;
}
export async function financialDashboard(q: Query): Promise<AirlineFinancialDashboard> { return filtered(await state(), q).summary; }
function record(s: Snapshot, index: number): AirlineFinancialRecord {
  const r = s.rows[index];
  return { id: r[15] as number, metricId: r[0] as number, metric: text(s, r, 0), category: text(s, r, 1),
    airline: text(s, r, 2), financialYear: text(s, r, 3), period: text(s, r, 4), fiscalYearEnd: text(s, r, 5),
    currency: text(s, r, 6), status: text(s, r, 7), scope: text(s, r, 8), ifrs: text(s, r, 9),
    inAdministration: text(s, r, 10), sourceDate: text(s, r, 11), sourceMetricId: text(s, r, 12),
    sourceCategoryId: text(s, r, 13), amount: r[14] };
}
const sortCols = { metric: 0, category: 1, airline: 2, financialYear: 3, period: 4, fiscalYearEnd: 5,
  currency: 6, status: 7, scope: 8, ifrs: 9, inAdministration: 10, amount: 14 } as const;
function ordered(st: State, q: Query): number[] {
  const f = filtered(st, q), search = ci(q.search ?? ""), col = sortCols[q.sort ?? "fiscalYearEnd"];
  const key = JSON.stringify([q.airline && ci(q.airline), q.financialYear && ci(q.financialYear), q.period && ci(q.period),
    metricIds(q, st.s), search, col, q.direction ?? "asc"]);
  const hit = windows.get(key);
  if (hit) return hit;
  const s = st.s;
  const indexes = search ? f.indexes.filter(i => {
    const r = s.rows[i];
    return r.slice(0, 14).some((_, c) => ci(text(s, r, c)).includes(search)) || String(r[14] ?? "").includes(search);
  }) : [...f.indexes];
  const direction = q.direction === "desc" ? -1 : 1;
  indexes.sort((ia, ib) => {
    const a = s.rows[ia], b = s.rows[ib];
    const av = col === 14 ? a[14] : text(s, a, col), bv = col === 14 ? b[14] : text(s, b, col);
    if (av == null || av === "") return bv == null || bv === "" ? ia - ib : 1;
    if (bv == null || bv === "") return -1;
    const cmp = typeof av === "number" && typeof bv === "number" ? av - bv : compare(String(av), String(bv));
    return cmp * direction || compare(text(s, a, 2), text(s, b, 2)) || compare(text(s, a, 0), text(s, b, 0)) ||
      compare(text(s, a, 3), text(s, b, 3)) || ia - ib;
  });
  boundedSet(windows, key, indexes, 8);
  return indexes;
}
export async function financialRecords(q: Query): Promise<AirlineFinancialRecords> {
  const st = await state(), indexes = ordered(st, q), offset = q.offset ?? 0, limit = q.limit ?? 200;
  return { rows: indexes.slice(offset, offset + limit).map(i => record(st.s, i)), total: indexes.length,
    nextOffset: offset + limit < indexes.length ? offset + limit : null };
}
export async function financialStatement(id: number): Promise<AirlineFinancialStatement | null> {
  const st = await state(), choice = st.choices[id];
  if (!choice) return null;
  const records = st.groups[id].map(i => record(st.s, i));
  const lines = (order: string[]) => records.filter(r => order.includes(r.metric))
    .sort((a, b) => order.indexOf(a.metric) - order.indexOf(b.metric));
  const recognized = new Set([...balanceOrder, ...profitOrder]);
  if (records.some(r => !recognized.has(r.metric))) throw new Error("Unclassified statement metric");
  return { choice, balanceSheet: lines(balanceOrder), profitLoss: lines(profitOrder),
    notes: [
      `Reported source lines only for ${choice.airline}, ${choice.financialYear}, ${choice.period}, ${choice.scope}, ${choice.fiscalYearEnd}.`,
      "Amounts use the source currency and source scale. No missing line is replaced by zero, and no additional subtotal is calculated.",
      "Statements may be partial. Scope and fiscal year-end are isolated explicitly; other period and scope combinations are not combined.",
    ] };
}

type RatioQuery = ReturnType<typeof GetAirlineFinancialRatiosQueryParams.parse>;
function basisMatches(choice: AirlineStatementChoice, basis: {
  airline: string; scope: string; fiscalYearEnd: string; currency: string; status: string; ifrs: string; inAdministration: string;
}) {
  return ci(choice.airline) === ci(basis.airline) && ci(choice.scope) === ci(basis.scope) &&
    ci(choice.fiscalYearEnd) === ci(basis.fiscalYearEnd) && ci(choice.currency) === ci(basis.currency) &&
    ci(choice.status) === ci(basis.status) && ci(choice.ifrs) === ci(basis.ifrs) &&
    ci(choice.inAdministration) === ci(basis.inAdministration);
}
function ratioSeries(st: State, basis: Parameters<typeof basisMatches>[1], period?: string): AirlineFinancialRatioStatement[] {
  const source: SourceFinancialStatement[] = [];
  for (let index = 0; index < st.choices.length; index++) {
    const choice = st.choices[index];
    if (basisMatches(choice, basis)) source.push({ choice, records: st.groups[index].map((rowIndex) => record(st.s, rowIndex)) });
  }
  const ratios = calculateFinancialRatios(source);
  return period ? ratios.filter((statement) => ci(statement.period) === ci(period)) : ratios;
}
export async function financialRatios(q: RatioQuery): Promise<AirlineFinancialRatios> {
  const st = await state();
  const primaryBasis = {
    airline: q.airline, scope: q.scope, fiscalYearEnd: q.fiscalYearEnd, currency: q.currency,
    status: q.status, ifrs: q.ifrs, inAdministration: q.inAdministration,
  };
  const compareFields = [q.compareScope, q.compareFiscalYearEnd, q.compareCurrency, q.compareStatus, q.compareIfrs, q.compareInAdministration];
  const hasComparisonBasis = compareFields.some((value) => value !== undefined);
  if (hasComparisonBasis && compareFields.some((value) => value === undefined)) {
    throw new FinancialQueryError("A comparison basis must include scope, fiscal year-end, currency, status, IFRS and administration status");
  }
  const comparisonBasis = hasComparisonBasis
    ? ratioSeries(st, {
        airline: q.airline, scope: q.compareScope!, fiscalYearEnd: q.compareFiscalYearEnd!, currency: q.compareCurrency!,
        status: q.compareStatus!, ifrs: q.compareIfrs!, inAdministration: q.compareInAdministration!,
      }, q.period)
    : null;
  const comparisonAirline = q.compareAirline
    ? ratioSeries(st, { ...primaryBasis, airline: q.compareAirline }, q.period)
    : null;
  return {
    source: st.s.source, sheet: st.s.sheet, sourceDate: st.options.sourceDate,
    primary: ratioSeries(st, primaryBasis, q.period), comparisonBasis, comparisonAirline,
  };
}

type AnalyticsQuery = ReturnType<typeof GetAirlineFinancialAnalyticsQueryParams.parse>;
export async function financialAnalytics(q: AnalyticsQuery): Promise<AirlineFinancialAnalytics> {
  const st = await state();
  const selection = {
    airline: q.airline, scope: q.scope, fiscalYearEnd: q.fiscalYearEnd, currency: q.currency,
    status: q.status, ifrs: q.ifrs, inAdministration: q.inAdministration, period: q.period,
  };
  const matched = st.choices.flatMap((choice, index) =>
    matchesFinancialAnalyticsSelection(choice, selection)
      ? [{ choice, records: st.groups[index].map((rowIndex) => record(st.s, rowIndex)) }]
      : [],
  );
  return {
    source: st.s.source,
    sheet: st.s.sheet,
    sourceDate: st.options.sourceDate,
    period: q.period,
    statements: buildFinancialAnalytics(matched),
  };
}
