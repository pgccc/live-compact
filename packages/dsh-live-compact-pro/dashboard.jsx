import * as React from "react";
import { periodLabels } from "./periods.js";
import { formatCount, formatRate } from "../../src/core/statistics.ts";

function number(value) {
  const short = formatCount(value);
  const full = formatCount(value, true);
  return short === full ? short : <span title={full} aria-label={full}>{short}</span>;
}
const secondary = "var(--dsw-alias-label-secondary)";
const border = "1px solid var(--dsw-alias-settings-card-stroke)";
const panel = {
  background: "var(--dsw-alias-settings-card-fill)", border,
  borderRadius: "var(--dsw-radius-xl, 14px)", padding: "16px 18px",
};
const row = { display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" };
const label = { color: secondary, fontSize: 13 };
const accent = "light-dark(#087862, #62e4ce)";

const tint = "color-mix(in srgb, " + accent + " 9%, transparent)";
const control = { font: "inherit", cursor: "pointer", color: "inherit", border: 0 };
const metrics = { savedTokens: "节省 tokens", batches: "压缩次数" };

function Chart({ points, metric, hourly }) {
  const [selected, setSelected] = React.useState(null);
  const current = points.find(p => p.time === selected) ?? points.at(-1);
  if (!current) return <span style={label}>暂无记录</span>;
  const peak = Math.max(...points.map(p => p[metric]));
  const unit = 10 ** Math.floor(Math.log10(Math.max(peak, 1)));
  const top = Math.ceil(peak / unit) * unit;
  const tick = p => hourly ? p.time.slice(11) + ":00" : p.time.slice(5).replace("-", "/");
  const describe = (p, exact = true) =>
    `${tick(p)} · 压缩 ${formatCount(p.batches, exact)} 次 · 节省 ${formatCount(p.savedTokens, exact)} tokens`;
  const step = points.length <= 7 ? 1 : Math.ceil((points.length - 1) / 4);
  const axis = { ...label, fontSize: 11, whiteSpace: "nowrap" };
  return (
    <div>
      <div style={{ ...row, marginBottom: 14, fontSize: 13 }}>
        <span style={label}>{hourly ? "每小时" : "每日"}{metrics[metric]}</span>
        <span aria-live="polite">{describe(current, selected === current.time)}</span>
      </div>
      {peak === 0
        ? <div style={{ ...label, padding: "32px 0", textAlign: "center" }}>这段时间没有{metric === "batches" ? "新增压缩" : "节省 token"}。</div>
        : <div style={{ display: "flex", gap: 9, marginBottom: 24 }}>
          <div style={{ ...axis, display: "flex", flexDirection: "column", justifyContent: "space-between", textAlign: "right", margin: "-8px 0" }}>
            <span>{number(top)}</span><span>{top % 2 ? "" : number(top / 2)}</span><span>0</span>
          </div>
          <div style={{ display: "flex", flex: 1, height: 124, position: "relative", borderBottom: border, borderTop: border }}
            role="group" aria-label={metrics[metric] + "趋势"}>
            <div style={{ position: "absolute", width: "100%", top: "50%", borderTop: border }} />
            {points.map((p, i) => {
              const last = i === points.length - 1;
              const showTick = i === 0 || last || (i % step === 0 && points.length - i - 1 >= step * .7);
              const active = p === current;
              return (
                <button key={p.time} type="button" aria-label={describe(p)} aria-pressed={active}
                  onMouseEnter={() => setSelected(p.time)} onFocus={() => setSelected(p.time)} onClick={() => setSelected(p.time)}
                  style={{ ...control, padding: 0, flex: 1, minWidth: 0, position: "relative",
                    display: "flex", alignItems: "end", justifyContent: "center", background: active ? tint : "transparent" }}>
                  <span style={{ width: "70%", maxWidth: 34, borderRadius: "4px 4px 0 0",
                    height: p[metric] ? `max(2px, ${100 * p[metric] / top}%)` : 1,
                    opacity: active ? 1 : .58, background: accent }} />
                  {showTick && <span style={{ ...axis, position: "absolute", top: "calc(100% + 5px)",
                    left: i === 0 && points.length > 7 ? 0 : undefined, right: last && points.length > 7 ? 0 : undefined }}>{tick(p)}</span>}
                </button>
              );
            })}
          </div>
        </div>}
    </div>
  );
}

function Trends({ stats, range, setRange }) {
  const [metric, setMetric] = React.useState("savedTokens");
  const selected = stats.periods?.find(p => p.period === range);
  return (
    <div style={{ ...panel, display: "grid", gap: 16, minWidth: 0 }}>
      <div style={row}>
        <strong>压缩趋势</strong>
        {selected && <div style={{ border, borderRadius: 9, padding: 2, fontSize: 12 }}>
          {Object.entries(metrics).map(([key, title]) => (
            <button key={key} type="button" aria-pressed={key === metric} onClick={() => setMetric(key)}
              style={{ ...control, padding: "4px 10px", borderRadius: 6, background: key === metric ? tint : "transparent",
                color: key === metric ? accent : secondary }}>{title}</button>
          ))}
        </div>}
      </div>
      {!selected ? <span style={label}>暂无分时数据。新版首次处理请求后开始统计，旧版记录仅计入累计值。</span> : <>
        <div style={{ display: "grid", gridTemplateColumns: "repeat(3, minmax(0, 1fr))", gap: 8 }}>
          {stats.periods.map(p => {
            const active = range === p.period;
            return <button type="button" key={p.period} aria-pressed={active}
              title={`压缩 ${formatCount(p.batches, true)} 次 · 节省 ${formatCount(p.savedTokens, true)} tokens`} onClick={() => setRange(p.period)}
              style={{ ...control, padding: "8px 10px", borderRadius: 10, textAlign: "left",
                border: active ? "1px solid " + accent : border, background: active ? tint : "transparent" }}>
              <div style={{ ...label, color: active ? accent : secondary }}>{periodLabels[p.period]}</div>
              <div style={{ fontSize: "clamp(15px, 2vw, 21px)", fontWeight: 560, overflowWrap: "anywhere" }}>
                {number(p[metric])}
              </div>
              <div style={{ ...label, fontSize: 12, overflowWrap: "anywhere" }}>
                {metric === "savedTokens" ? <>压缩 {number(p.batches)} 次</> : <>节省 {number(p.savedTokens)} tokens</>}
              </div>
            </button>;
          })}
        </div>
        <Chart key={range} points={selected.points} metric={metric} hourly={range === "today"} />
        <div style={{ ...label, fontSize: 12 }}>本机时间 · 含今天 · 自 {stats.trackingSince.replace("T", " ")} 开始记录</div>
      </>}
    </div>
  );
}

function ModelSavings({ stats, period, onChange }) {
  const selected = stats.periods?.find(p => p.period === period);
  const { models = [], savedTokens } = selected ?? stats;
  const ranges = [{ period: "all" }, ...(stats.periods ?? [])];
  return (
    <section aria-label="按模型统计" style={{ ...panel, display: "grid", gap: 14 }}>
      <div style={row}>
        <strong>按模型统计</strong>
        <div style={{ border, borderRadius: 9, padding: 2, fontSize: 12 }}>
          {ranges.map(({ period: key }) => {
            const active = key === (selected?.period ?? "all");
            return <button key={key} type="button" aria-pressed={active} onClick={() => onChange(key)}
              style={{ ...control, padding: "4px 8px", borderRadius: 6,
                color: active ? accent : secondary, background: active ? tint : "transparent" }}>
              {periodLabels[key] ?? "累计"}
            </button>;
          })}
        </div>
      </div>
      {!models.length ? <span style={label}>这段时间没有新增压缩。</span> :
        <table style={{ width: "100%", tableLayout: "fixed", borderCollapse: "collapse", textAlign: "right" }}>
          <thead style={label}>
            <tr>
              <th scope="col" style={{ textAlign: "left", fontWeight: 400 }}>模型</th>
              <th scope="col" style={{ width: "22%", fontWeight: 400 }}>压缩次数</th>
              <th scope="col" style={{ width: "29%", fontWeight: 400 }}>节省 tokens</th>
            </tr>
          </thead>
          <tbody>
            {models.map(m => (
              <tr key={m.model ?? ""}>
                <th scope="row" style={{ paddingTop: 10, textAlign: "left", fontWeight: 500, overflowWrap: "anywhere" }}>
                  {m.model ?? "未归属"}
                  <div style={{ height: 4, borderRadius: 2, marginTop: 5, background: tint }}>
                    <div style={{ width: (savedTokens ? 100 * m.savedTokens / savedTokens : 0) + "%",
                      background: m.model ? accent : secondary, height: "100%", borderRadius: 2 }} />
                  </div>
                </th>
                <td style={{ paddingTop: 10 }}>{number(m.batches)}</td>
                <td style={{ paddingTop: 10, fontWeight: 550 }}>{number(m.savedTokens)}</td>
              </tr>
            ))}
          </tbody>
        </table>}
      {models.some(m => m.model === null) &&
        <span style={label}>未归属包含旧版记录和没有可用模型名的压缩。</span>}
    </section>
  );
}

function Overview({ stats }) {
  const [range, setRange] = React.useState("7d");
  const [allModels, setAllModels] = React.useState(false);
  function selectPeriod(period) {
    setAllModels(period === "all");
    if (period !== "all") setRange(period);
  }
  const { measured, compressionRate, triggerRate, cacheReadRate } = stats;
  const impact = stats.periods?.find(p => p.period === range)?.impact;
  const rate = value => formatRate(value, "—");
  return (
    <>
      <Trends stats={stats} range={range} setRange={selectPeriod} />
      {impact?.netTokens != null && <section style={{ ...panel, display: "grid", gap: 10 }} aria-label="输入变化">
        <div style={row}>
          <strong>{periodLabels[range]} · 估算净{impact.netTokens < 0 ? "增加" : "减少"}</strong>
          <strong style={{ fontSize: 22, color: impact.netTokens > 0 ? accent : "inherit" }}>
            {number(Math.abs(impact.netTokens))} tokens
          </strong>
        </div>
        <div style={row}><span>新增摘录减少</span><span>{number(impact.newTokens)}</span></div>
        <div style={row}><span>另行回填占用</span><span>{number(impact.extraRecallTokens)}</span></div>
        <div style={label}>已扣除摘录卡和卡内证据，另行回填只扣一次。旧卡后续复用不重复计入。</div>
        {!!impact.observations && <div style={{ ...label, borderTop: border, paddingTop: 10 }}>
          用量记录 {number(impact.observations)} 条 · 输入 {number(impact.inputTokens)}（含缓存读取 {number(impact.cacheReadTokens)}）· 输出 {number(impact.outputTokens)}
        </div>}
        {impact.reportedSpendUSD != null && <div style={row}><span>上游回报 · {impact.reported} 条</span><strong>${impact.reportedSpendUSD.toFixed(8)}</strong></div>}
        {impact.estimatedSpendUSD != null && <div style={row}><span>模型估算 · {impact.priced} 条</span><strong>${impact.estimatedSpendUSD.toFixed(8)}</strong></div>}
        <div style={label}>缓存读取和普通输入的单价可能不同。费用变化需要与关闭压缩的同类任务对照。</div>
      </section>}
      <ModelSavings stats={stats} period={allModels ? "all" : range} onChange={selectPeriod} />
      <div style={panel}>
        <div style={label}>累计新增摘录减少 · 估算 tokens</div>
        <div style={{ fontSize: 34, lineHeight: 1.4, fontWeight: 600, color: accent }}>
          {number(stats.savedTokens)}
        </div>
        <dl style={{
          display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(105px, 1fr))",
          gap: 14, margin: "16px 0 0", paddingTop: 16, borderTop: border,
        }}>
          {[["压缩次数", number(stats.batches)], ["摘录卡", number(stats.cards)],
            ["压缩率", rate(compressionRate)], ["触发率", rate(triggerRate)]].map(([name, value]) =>
            <div key={name}>
              <dt style={label}>{name}</dt>
              <dd style={{ fontSize: 21, fontWeight: 550, margin: "3px 0 0" }}>{value}</dd>
            </div>)}
        </dl>
      </div>
      <div style={{ display: "grid", gap: 12 }}>
        <div style={row}>
          <strong>压缩前后</strong>
          <span style={label}>已计量 {number(measured.batches)} 批</span>
        </div>
        {compressionRate === null
          ? <div style={label}>{stats.batches ? "旧版未记录原文大小，历史节省量已保留。" : "暂无压缩记录。"}下一批压缩后显示压缩率。</div>
          : <>
            <div style={{ height: 10, borderRadius: 5, overflow: "hidden", background: "color-mix(in srgb, currentColor 15%, transparent)" }}>
              <div style={{ background: accent, width: compressionRate * 100 + "%", height: "100%" }} />
            </div>
            <div style={row}>
              <span style={{ color: accent }}>节省 {number(measured.savedTokens)}</span>
              <span>摘录 {number(measured.cardTokens)}</span>
            </div>
            <div style={label}>压缩率按节省量占被替换原文（{number(measured.originalTokens)} tokens）的比例计算。</div>
          </>}
      </div>
      <div style={{ ...panel, display: "grid", gap: 12 }}>
        <div style={row}><span>触发压缩的步骤</span><strong>{number(stats.batches)} / {number(stats.requests)}</strong></div>
        <div style={row}><span>缓存读取占比</span><strong>{rate(cacheReadRate)}</strong></div>
        <div style={{ ...label, borderTop: border, paddingTop: 12 }}>
          一步生成多张摘录卡只计一次压缩。节省量已扣除摘录占用，实际用量以供应商账单为准。
        </div>
      </div>
    </>
  );
}

export function Dashboard() {
  const [revision, refresh] = React.useReducer(n => n + 1, 0);
  const [stats, setStats] = React.useState(null);
  const [state, setState] = React.useState("loading");
  React.useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    setState("loading");
    async function load() {
      try {
        const response = await fetch("api/live-compact.stats", { signal, cache: "no-store" });
        if (!response.ok) throw Error("Stats unavailable");
        const data = await response.json();
        if (!signal.aborted) {
          setStats(data);
          setState("ready");
        }
      } catch {
        if (!signal.aborted) setState("error");
      }
    }
    load();
    return () => controller.abort();
  }, [revision]);

  return (
    <section aria-label="Live Compact 压缩统计" style={{
      display: "grid", gap: 22, padding: "8px 0", color: "var(--dsw-alias-label-primary)",
      fontSize: 14, lineHeight: 1.55, fontVariantNumeric: "tabular-nums", userSelect: "text",
    }}>
      <div style={row}>
        <div>
          <h2 style={{ fontSize: 18, margin: 0, fontWeight: 550 }}>Live Compact</h2>
          <div style={label}>DSH 本机统计{stats?.updatedAt && " · 更新于 " + new Date(stats.updatedAt).toLocaleString("zh-CN")}</div>
        </div>
        <button type="button" disabled={state === "loading"} onClick={refresh}
          style={{ ...panel, color: "inherit", cursor: "pointer", padding: "5px 14px", fontSize: 13 }}>
          {state === "loading" ? "读取中…" : "刷新"}
        </button>
      </div>
      {state === "error" && <div role="alert">读取失败，请确认插件已启用后刷新。{stats && "下方保留上次读取的数据。"}</div>}
      {stats && <Overview stats={stats} />}
    </section>
  );
}
