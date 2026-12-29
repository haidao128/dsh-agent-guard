/**
 * dsh-agent-guard - browser half.
 *
 * A small whale-shield button in the bottom-right overlay: click it to open a
 * card with the last 7 days of guard stats (blocks / warns / failed calls /
 * rule hits / mistake weight board / L4 rules). Data comes from
 * GET /api/dsh-agent-guard/report (same-origin fetch, no token handling).
 *
 * Deliberate choices:
 *   honest      numbers are pulled from the ledger; a failure shows an error
 *               line instead of a fake "all clear".
 *   controllable the card can flip the guard on/off via POST /api/dsh-agent-guard/guard
 *               (host writes guard.json; the host core re-reads it per call).
 */
window.__ModuleLoader__.load({ id: "dsh-agent-guard",
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;
		Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
		const react = require("react");
		const h = react.createElement;
		const API = "/api/dsh-agent-guard";

		async function getJson(path) {
			const res = await fetch(API + path, { headers: { accept: "application/json" }, cache: "no-store" });
			const body = await res.json().catch(() => null);
			if (!res.ok) throw new Error((body && body.error) || "HTTP " + res.status);
			return body;
		}

		async function postJson(path, payload) {
			const res = await fetch(API + path, {
				method: "POST",
				headers: { "content-type": "application/json", accept: "application/json" },
				body: JSON.stringify(payload == null ? {} : payload)
			});
			const body = await res.json().catch(() => null);
			if (!res.ok || (body && body.ok === false)) throw new Error((body && body.error) || ("HTTP " + res.status));
			return body;
		}

		const COLORS = {
			card: "light-dark(#ffffff, #2b2d31)",
			line: "light-dark(#e6e8ec, #3a3d43)",
			text: "light-dark(#1f2329, #e8eaee)",
			muted: "light-dark(#7a828e, #9aa1ab)",
			primary: "#2563eb",
			danger: "#dc2626",
			ok: "#16a34a",
			warn: "#d97706"
		};

		function Row({ label, value, tone }) {
			return h("div", { style: { display: "flex", justifyContent: "space-between", alignItems: "baseline", gap: "10px", marginTop: "4px" } },
				h("span", { style: { color: COLORS.muted, flex: "1 1 auto", minWidth: 0, overflowWrap: "anywhere" } }, label),
				h("span", { style: { fontWeight: 600, color: tone || COLORS.text, flex: "0 0 auto", maxWidth: "55%", textAlign: "right", overflowWrap: "anywhere" } }, value)
			);
		}

		function MetricLine({ label, value }) {
			return h("div", { style: { display: "flex", justifyContent: "space-between", alignItems: "baseline", gap: "8px", marginTop: "2px", fontSize: "12px" } },
				h("span", { style: { color: COLORS.muted, flex: "1 1 auto", minWidth: 0, overflowWrap: "anywhere" } }, label),
				h("span", { style: { flex: "0 0 auto", maxWidth: "60%", textAlign: "right", overflowWrap: "anywhere" } }, value)
			);
		}

		function Card({ onClose }) {
			const [data, setData] = react.useState(null);
			const [error, setError] = react.useState(null);
			const [busy, setBusy] = react.useState(false);
			const [toggling, setToggling] = react.useState(false);
			const [qqInput, setQqInput] = react.useState("");
			const [qqBusy, setQqBusy] = react.useState(false);
			const [cands, setCands] = react.useState(null);
			const [candBusy, setCandBusy] = react.useState(false);
			const [tab, setTab] = react.useState("state");
			const [rulesData, setRulesData] = react.useState(null);
			const [rulesError, setRulesError] = react.useState(null);
			const [rulesBusy, setRulesBusy] = react.useState(false);
			const [savingRule, setSavingRule] = react.useState("");
			const [customText, setCustomText] = react.useState("[]");
			const [trialText, setTrialText] = react.useState('{"name":"write","arguments":{"file_path":"notes.md","content":"test"}}');
			const [trialResult, setTrialResult] = react.useState(null);
			const [trialError, setTrialError] = react.useState("");
			const [shadowItems, setShadowItems] = react.useState(null);
			const [autoBusy, setAutoBusy] = react.useState(false);
			const [metricBusy, setMetricBusy] = react.useState(false);

			const load = react.useCallback(async () => {
				setBusy(true);
				setError(null);
				try {
					const next = await getJson("/report");
					setData(next);
				} catch (e) {
					setError(e && e.message ? e.message : String(e));
				} finally {
					setBusy(false);
				}
			}, []);

			react.useEffect(() => { void load(); }, [load]);

			const enabled = data ? data.enabled === true : true;
			const toggle = react.useCallback(async () => {
				setToggling(true);
				setError(null);
				try {
					const res = await fetch(API + "/guard", {
						method: "POST",
						headers: { "content-type": "application/json" },
						body: JSON.stringify({ enabled: !(data && data.enabled === true) })
					});
					const body = await res.json().catch(() => null);
					if (!res.ok || !body || body.ok !== true) throw new Error((body && body.error) || ("HTTP " + res.status));
					await load();
				} catch (e) {
					setError(e && e.message ? e.message : String(e));
				} finally {
					setToggling(false);
				}
			}, [data]);

			const saveQQ = react.useCallback(async (value) => {
				setQqBusy(true);
				setError(null);
				try {
					const res = await fetch(API + "/config", {
						method: "POST",
						headers: { "content-type": "application/json" },
						body: JSON.stringify({ qqOpenId: value })
					});
					const body = await res.json().catch(() => null);
					if (!res.ok || !body || body.ok !== true) throw new Error((body && body.error) || ("HTTP " + res.status));
					setQqInput("");
					await load();
				} catch (e) {
					setError(e && e.message ? e.message : String(e));
				} finally {
					setQqBusy(false);
				}
			}, [load]);

			const detectQQ = react.useCallback(async () => {
				setCandBusy(true);
				setError(null);
				try {
					const res = await fetch(API + "/config/candidates", { method: "POST" });
					const body = await res.json().catch(() => null);
					if (!res.ok || !body || body.ok !== true) throw new Error((body && body.error) || ("HTTP " + res.status));
					setCands(Array.isArray(body.candidates) ? body.candidates : []);
				} catch (e) {
					setError(e && e.message ? e.message : String(e));
				} finally {
					setCandBusy(false);
				}
			}, []);

			const loadRules = react.useCallback(async () => {
				setRulesBusy(true);
				setRulesError(null);
				try {
					const [next, shadow] = await Promise.all([getJson("/rules"), getJson("/rules/shadow")]);
					setRulesData(next);
					setShadowItems(Array.isArray(shadow.items) ? shadow.items : []);
					setCustomText(JSON.stringify((next.config && next.config.customRules) || [], null, 2));
				} catch (e) {
					setRulesError(e && e.message ? e.message : String(e));
				} finally {
					setRulesBusy(false);
				}
			}, []);

			const loadShadow = react.useCallback(async () => {
				try {
					const shadow = await getJson("/rules/shadow");
					setShadowItems(Array.isArray(shadow.items) ? shadow.items : []);
				} catch { /* ignore */ }
			}, []);

			const saveCustomRules = react.useCallback(async () => {
				setRulesError(null);
				try {
					let parsed;
					try { parsed = JSON.parse(customText || "[]"); } catch (e) { throw new Error("自定义规则 JSON 无效：" + e.message); }
					const base = rulesData && rulesData.config ? rulesData.config : {};
					const config = Object.assign({}, base, { customRules: parsed });
					const body = await postJson("/rules", { config });
					setRulesData((prev) => prev ? Object.assign({}, prev, { config: body.config || config }) : prev);
					setCustomText(JSON.stringify((body.config && body.config.customRules) || [], null, 2));
					await loadShadow();
				} catch (e) {
					setRulesError(e && e.message ? e.message : String(e));
				}
			}, [customText, rulesData, loadShadow]);

			const trialRules = react.useCallback(async () => {
				setTrialError("");
				setTrialResult(null);
				try {
					let parsedCustom;
					let parsedTool;
					try { parsedCustom = JSON.parse(customText || "[]"); } catch (e) { throw new Error("自定义规则 JSON 无效：" + e.message); }
					try { parsedTool = JSON.parse(trialText || "{}"); } catch (e) { throw new Error("试跑工具 JSON 无效：" + e.message); }
					const base = rulesData && rulesData.config ? rulesData.config : {};
					const config = Object.assign({}, base, { customRules: parsedCustom });
					const body = await postJson("/rules/trial", { config, tool: parsedTool });
					setTrialResult(body);
				} catch (e) {
					setTrialError(e && e.message ? e.message : String(e));
				}
			}, [customText, trialText, rulesData]);

			const setOverride = react.useCallback(async (ruleId, action) => {
				setSavingRule(ruleId);
				setRulesError(null);
				try {
					const base = rulesData && rulesData.config ? rulesData.config : {};
					const overrides = Object.assign({}, base.rules || {});
					if (action) overrides[ruleId] = { action };
					else delete overrides[ruleId];
					const config = Object.assign({}, base, { rules: overrides });
					const body = await postJson("/rules", { config });
					setRulesData((prev) => prev ? Object.assign({}, prev, { config: body.config || config }) : prev);
				} catch (e) {
					setRulesError(e && e.message ? e.message : String(e));
				} finally {
					setSavingRule("");
				}
			}, [rulesData]);

			const l4Action = react.useCallback(async (id, action) => {
				setError(null);
				try {
					await postJson("/l4/" + action, { id });
					await load();
				} catch (e) {
					setError(e && e.message ? e.message : String(e));
				}
			}, [load]);

			const markOutcome = react.useCallback(async (callId, ruleId, label) => {
				setMetricBusy(true);
				setError(null);
				try {
					await postJson("/outcome", { callId, ruleId, label });
					await Promise.all([load(), loadShadow()]);
				} catch (e) {
					setError(e && e.message ? e.message : String(e));
				} finally {
					setMetricBusy(false);
				}
			}, [load]);

			const rollbackAuto = react.useCallback(async (id) => {
				setAutoBusy(true);
				setError(null);
				try {
					await postJson("/autonomy/rollback", { id });
					await load();
				} catch (e) {
					setError(e && e.message ? e.message : String(e));
				} finally {
					setAutoBusy(false);
				}
			}, [load]);

			const rollbackL4 = react.useCallback(async (id) => {
				setAutoBusy(true);
				setError(null);
				try {
					await postJson("/l4/rollback", { id });
					await load();
				} catch (e) {
					setError(e && e.message ? e.message : String(e));
				} finally {
					setAutoBusy(false);
				}
			}, [load]);

			const toggleAuto = react.useCallback(async () => {
				setAutoBusy(true);
				setError(null);
				try {
					const cur = data && data.autonomy && data.autonomy.config && data.autonomy.config.enabled === true;
					await postJson("/autonomy", { enabled: !cur });
					await load();
				} catch (e) {
					setError(e && e.message ? e.message : String(e));
				} finally {
					setAutoBusy(false);
				}
			}, [data, load]);

			const btnStyle = {
				border: "1px solid " + COLORS.line,
				background: "transparent",
				color: COLORS.text,
				borderRadius: "6px",
				padding: "2px 8px",
				fontSize: "12px",
				cursor: "pointer"
			};

			const ruleHits = data && Array.isArray(data.ruleHits) ? data.ruleHits : [];
			const top = data && Array.isArray(data.top) ? data.top : [];
			const drafts = data && Array.isArray(data.drafts) ? data.drafts : [];
			const shadows = data && Array.isArray(data.shadows) ? data.shadows : [];
			const actives = data && Array.isArray(data.actives) ? data.actives : [];

			return h("div", {
				style: {
					position: "fixed",
					right: "18px",
					bottom: "74px",
					width: "300px",
					padding: "14px",
					borderRadius: "14px",
					background: COLORS.card,
					color: COLORS.text,
					border: "1px solid " + COLORS.line,
					boxShadow: "0 18px 44px rgba(0,0,0,.28)",
					fontSize: "13px",
					lineHeight: 1.55,
					maxHeight: "calc(100vh - 120px)",
					overflowY: "auto",
					zIndex: 901
				}
			},
				h("div", { style: { display: "flex", alignItems: "center", justifyContent: "space-between" } },
					h("div", { style: { fontWeight: 700, fontSize: "14px" } }, "护栏"),
					h("div", { style: { display: "flex", gap: "6px" } },
						h("button", {
							onClick: load,
							disabled: busy,
							title: "刷新",
							style: { border: "none", background: "transparent", color: COLORS.muted, cursor: busy ? "default" : "pointer", fontSize: "15px", lineHeight: 1 }
						}, busy ? "…" : "↻"),
						h("button", {
							onClick: onClose,
							title: "收起",
							style: { border: "none", background: "transparent", color: COLORS.muted, cursor: "pointer", fontSize: "16px", lineHeight: 1 }
						}, "×")
					)
				),
				h("div", { style: { display: "flex", gap: "6px", marginTop: "6px" } },
					h("button", {
						onClick: () => setTab("state"),
						style: Object.assign({}, btnStyle, tab === "state" ? { borderColor: COLORS.primary, color: COLORS.primary } : {}),
					}, "状态"),
					h("button", {
						onClick: () => { setTab("rules"); if (!rulesData && !rulesBusy) void loadRules(); },
						style: Object.assign({}, btnStyle, tab === "rules" ? { borderColor: COLORS.primary, color: COLORS.primary } : {}),
					}, "规则"),
					h("button", {
						onClick: () => { setTab("audit"); void load(); },
						style: Object.assign({}, btnStyle, tab === "audit" ? { borderColor: COLORS.primary, color: COLORS.primary } : {}),
					}, "审计")
				),
				h("div", { style: { display: "flex", alignItems: "center", justifyContent: "space-between", marginTop: "6px" } },
					h("span", { style: { fontWeight: 600, color: enabled ? COLORS.ok : COLORS.danger } },
						"护栏：" + (enabled ? "已开启" : "已关闭")),
					h("button", {
						onClick: toggle,
						disabled: toggling,
						style: {
							border: "1px solid " + (enabled ? COLORS.line : COLORS.danger),
							background: enabled ? "transparent" : COLORS.danger,
							color: enabled ? COLORS.danger : "#fff",
							borderRadius: "8px",
							padding: "2px 10px",
							fontSize: "12px",
							cursor: toggling ? "default" : "pointer"
						}
					}, toggling ? "…" : (enabled ? "关闭" : "开启"))
				),
				error
					? h("div", { style: { marginTop: "8px", color: COLORS.danger } }, "拉取失败：" + error)
					: h("div", null,
						h(Row, { label: "拦截 / 告警", value: data ? (data.blocks + " / " + data.warns) : "…" }),
						h(Row, { label: "失败调用", value: data ? String(data.fails) : "…", tone: data && data.fails > 0 ? COLORS.warn : undefined }),
						h(Row, { label: "L4 命中", value: data ? String(data.l4hits) : "…" }),
						ruleHits.length
							? h("div", { style: { marginTop: "8px" } },
								h("div", { style: { color: COLORS.muted, fontWeight: 600, fontSize: "12px" } }, "规则命中（7 天）"),
								ruleHits.map((r) => h(Row, { key: r.rule, label: r.rule, value: "×" + r.count })))
							: null,
						data && data.metrics
							? h("div", { style: { marginTop: "8px", paddingTop: "8px", borderTop: "1px solid " + COLORS.line } },
								h("div", { style: { color: COLORS.muted, fontWeight: 600, fontSize: "12px" } }, "效果指标（" + data.metrics.windowDays + " 天）"),
								h(Row, { label: "命中", value: String(data.metrics.totalHits) }),
								h(Row, { label: "确认 Tp / Fp", value: data.metrics.confirmedTp + " / " + data.metrics.confirmedFp }),
								h(Row, { label: "误报率", value: data.metrics.fpRate == null ? "暂无" : Math.round(data.metrics.fpRate * 100) + "%" }),
								h(Row, { label: "覆盖率", value: data.metrics.coverage == null ? "暂无" : Math.round(data.metrics.coverage * 100) + "%" }),
								h(Row, { label: "missed / 未标注", value: data.metrics.missed + " / " + data.metrics.unknown }),
								data.metrics.byKind
									? h("div", { style: { marginTop: "6px" } },
										h("div", { style: { color: COLORS.muted, fontWeight: 600, fontSize: "12px" } }, "分类型"),
										(() => {
											const pct = (v) => (v == null ? "暂无" : Math.round(v * 100) + "%");
											const prev = (data.metrics.previous && data.metrics.previous.byKind) || {};
											const one = (name, cur, p) => h("div", { key: name, style: { marginTop: "4px" } },
												h("div", { style: { color: COLORS.muted, fontSize: "11px" } }, name),
												h("div", { style: { fontSize: "12px", overflowWrap: "anywhere" } },
													"命中" + cur.hits + " · Tp" + cur.confirmedTp + " · Fp" + cur.confirmedFp + " · 误报率" + pct(cur.fpRate) + " · 覆盖" + pct(cur.coverage) + "（上窗 误报率" + pct(p && p.fpRate) + "）"));
											return [
												one("防错", data.metrics.byKind.prevent, prev.prevent),
												one("提醒", data.metrics.byKind.remind, prev.remind),
												h("div", { key: "shadow", style: { marginTop: "4px", fontSize: "12px", color: COLORS.muted } }, "shadow 命中" + (data.metrics.byKind.shadow ? data.metrics.byKind.shadow.hits : 0))
											];
										})()
									)
									: null,
								data.metrics.previous
									? h(Row, { label: "上窗同期", value: "命中" + data.metrics.previous.totalHits + " · 误报率" + (data.metrics.previous.fpRate == null ? "暂无" : Math.round(data.metrics.previous.fpRate * 100) + "%") + " · 覆盖率" + (data.metrics.previous.coverage == null ? "暂无" : Math.round(data.metrics.previous.coverage * 100) + "%") })
									: null,
								data.metrics.byProfile
									? h("div", { style: { marginTop: "6px" } },
										h("div", { style: { color: COLORS.muted, fontWeight: 600, fontSize: "12px" } }, "按画像"),
										Object.entries(data.metrics.byProfile).slice()
											.sort((a, b) => (a[0] === "unknown" ? 1 : 0) - (b[0] === "unknown" ? 1 : 0))
											.map(([p, s]) => h(MetricLine, { key: p, label: p === "unknown" ? "未分类" : p, value: "命中" + s.hits + " · Tp" + s.confirmedTp + " · Fp" + s.confirmedFp + " · missed" + s.missed })),
										Object.keys(data.metrics.byProfile).length === 0 ? h("div", { style: { color: COLORS.muted, fontSize: "12px" } }, "暂无") : null
									)
									: null,
								data.metrics.reminderFollowup
									? h(Row, { label: "提醒后 30 分钟", value: "复发" + data.metrics.reminderFollowup.recurred + " · 未复发" + data.metrics.reminderFollowup.notRecurred })
									: null,
								h(Row, { label: "工具失败率（背景）", value: data.metrics.failedTools && data.metrics.failedTools.per1000 != null ? (data.metrics.failedTools.per1000 / 10).toFixed(1) + "%" : "暂无" }),
								(() => {
									const a = data.autonomy || {};
									const ac = a.config || {};
									const hist = Array.isArray(a.history) ? a.history.slice(-4) : [];
									const recent = Array.isArray(a.recentHits) ? a.recentHits : [];
									const notices = Array.isArray(a.notices) ? a.notices : [];
									return h("div", { style: { marginTop: "4px" } },
										h("div", { style: { display: "flex", justifyContent: "space-between", alignItems: "center", marginTop: "4px" } },
											h("span", { style: { color: COLORS.muted, fontSize: "12px" } },
												"自动闭环：" + (ac.enabled ? "已开启" : "干跑观察") + (ac.autoBlockDemote ? " · block降级开" : "") + (a.complexity && a.complexity.conservative ? "（保守）" : "")),
											h("button", { onClick: toggleAuto, disabled: autoBusy, style: btnStyle }, autoBusy ? "…" : (ac.enabled ? "切回干跑" : "开启自动"))),
										a.summary ? h("div", { style: { color: COLORS.muted, fontSize: "11px", marginTop: "2px" } }, a.summary) : null,
										hist.map((x) => h("div", { key: x.id, style: { display: "flex", justifyContent: "space-between", gap: "4px", marginTop: "2px", fontSize: "11px" } },
											h("span", { style: { color: COLORS.muted, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" } },
												(x.kind || "") + " " + (x.ruleId || "") + " " + (x.fromAction || "") + "→" + (x.toAction || "")),
											h("button", { onClick: () => (String(x.kind || "").startsWith("l4-") ? rollbackL4(x.id) : rollbackAuto(x.id)), disabled: autoBusy, style: Object.assign({}, btnStyle, { padding: "1px 6px", fontSize: "11px" }) }, "恢复"))),
										recent.length
											? h("div", { style: { marginTop: "4px" } },
												h("div", { style: { color: COLORS.muted, fontSize: "11px" } }, "最近命中（可标误报）"),
												recent.map((x, i) => h("div", { key: i, style: { display: "flex", justifyContent: "space-between", alignItems: "center", gap: "4px", fontSize: "11px", marginTop: "2px" } },
													h("span", { style: { color: COLORS.muted, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" } }, x.ruleId + " · " + x.action + " · " + x.tool),
													h("button", { onClick: () => markOutcome(x.callId, x.ruleId, "confirmed_fp"), disabled: metricBusy, style: Object.assign({}, btnStyle, { padding: "1px 6px", fontSize: "11px" }) }, "标误报"))))
											: null,
										notices.length
											? h("div", { style: { marginTop: "4px", color: COLORS.muted, fontSize: "11px" } },
												"待展示通知：" + notices.map((n) => (n.priority === "safety" ? "安全" : "普通") + ":" + n.ruleId + " " + (n.fromAction || "") + "→" + (n.toAction || "")).join(" · "))
											: null
									);
								})())
							: null,
						top.length
							? h("div", { style: { marginTop: "8px" } },
								h("div", { style: { color: COLORS.muted, fontWeight: 600, fontSize: "12px" } }, "错题权重榜（仅未整改）"),
								top.map((r, i) => h(Row, { key: i, label: (i + 1) + ". " + r.ruleId + " " + r.type, value: "W" + Math.round(r.W * 10) / 10 + " ×" + r.count })))
							: null,
						data && data.mistakes && (data.mistakes.corrected || data.mistakes.archived)
							? h("div", { style: { marginTop: "4px", color: COLORS.muted, fontSize: "12px" } },
								"已改正 " + data.mistakes.corrected + " · 已归档 " + data.mistakes.archived + "（不占榜）")
							: null,
						h("div", { style: { marginTop: "8px", paddingTop: "8px", borderTop: "1px solid " + COLORS.line } },
							h(Row, { label: "L4 规则", value: data ? ("待评估 " + drafts.length + " · 观察中 " + shadows.length + " · 已启用 " + actives.length) : "…" }),
							drafts.slice(-3).map((d) => h("div", { key: d.id, style: { marginTop: "2px", color: COLORS.muted, fontSize: "12px" } },
								"[draft/" + (d.destination || "checklist") + "] " + String(d.title).slice(0, 30) + " 命中 " + d.hits + " · 误报 " + d.falsePositives + " · 自动评估中（无需人工确认）")),
							shadows.slice(-3).map((d) => h("div", { key: d.id, style: { marginTop: "2px", color: COLORS.warn, fontSize: "12px" } },
								"[shadow] " + String(d.title).slice(0, 34) + " 命中 " + d.hits + " · Tp " + (d.confirmedTp || 0) + " · 误报 " + d.falsePositives)),
							actives.slice(-3).map((d) => h("div", { key: d.id, style: { marginTop: "2px", color: COLORS.ok, fontSize: "12px" } },
								"[active/" + (d.destination || "mistake") + "] " + String(d.title).slice(0, 36)))
						)
					),
				error ? null : h("div", { style: { marginTop: "8px", paddingTop: "8px", borderTop: "1px solid " + COLORS.line } },
					h("div", { style: { display: "flex", justifyContent: "space-between", alignItems: "center" } },
						h("span", { style: { color: COLORS.muted } }, "QQ 通知 openid"),
						h("span", { style: { fontWeight: 600 } }, data ? (data.qqConfigured ? data.qqOpenIdMasked : "未配置") : "…")),
					h("div", { style: { display: "flex", gap: "6px", marginTop: "4px" } },
						h("input", {
							value: qqInput,
							onChange: (e) => setQqInput(e.target.value),
							placeholder: "粘贴私聊 openid（官方 QQ bot 下发）",
							spellCheck: false,
							style: { flex: 1, minWidth: 0, fontSize: "12px", padding: "3px 6px", borderRadius: "6px", border: "1px solid " + COLORS.line, background: "transparent", color: COLORS.text }
						}),
						h("button", { onClick: () => saveQQ(qqInput.trim()), disabled: qqBusy || qqInput.trim() === "", style: Object.assign({}, btnStyle, { opacity: qqBusy || qqInput.trim() === "" ? 0.5 : 1 }) }, qqBusy ? "…" : "保存"),
						h("button", { onClick: () => saveQQ(""), disabled: qqBusy || !(data && data.qqConfigured), style: Object.assign({}, btnStyle, { color: COLORS.danger, opacity: qqBusy || !(data && data.qqConfigured) ? 0.5 : 1 }) }, "清除")),
					h("div", { style: { display: "flex", alignItems: "center", gap: "6px", marginTop: "4px" } },
						h("button", { onClick: detectQQ, disabled: candBusy, style: Object.assign({}, btnStyle, { opacity: candBusy ? 0.5 : 1 }) }, candBusy ? "识别中…" : "从最近私聊识别"),
						h("span", { style: { color: COLORS.muted, fontSize: "11px" } }, "只认官方 QQ bot openid")),
					cands
						? h("div", { style: { marginTop: "4px" } },
							cands.length === 0
								? h("div", { style: { color: COLORS.muted, fontSize: "12px" } }, "没找到最近私聊记录。")
								: cands.slice(0, 5).map((c) => h("button", {
									key: c.openid,
									onClick: () => { setQqInput(c.openid); setCands(null); },
									title: "填入该 openid",
									style: { display: "block", width: "100%", textAlign: "left", border: "none", background: "transparent", color: COLORS.text, cursor: "pointer", fontSize: "12px", padding: "2px 0" }
								}, c.masked + (c.activityAt ? " · " + new Date(c.activityAt).toLocaleString() : ""))))
						: null),
				tab === "rules"
					? h("div", { style: { marginTop: "8px", paddingTop: "8px", borderTop: "1px solid " + COLORS.line } },
						rulesBusy && !rulesData ? h("div", { style: { color: COLORS.muted, fontSize: "12px" } }, "加载中…") : null,
						rulesError ? h("div", { style: { color: COLORS.danger, fontSize: "12px" } }, "规则加载失败：" + rulesError) : null,
						rulesData
							? h("div", null,
								h(Row, { label: "规则模式", value: String(rulesData.rulesMode || "v9") }),
								h(Row, { label: "环境包", value: Object.keys(rulesData.envPacks || {}).filter((k) => rulesData.envPacks[k]).join(" · ") || "无" }),
								(rulesData.builtin || []).map((r) => h("div", { key: r.id, style: { display: "flex", alignItems: "center", justifyContent: "space-between", gap: "6px", marginTop: "3px", fontSize: "12px" } },
									h("span", { title: r.title, style: { color: COLORS.muted } }, r.id + " " + String(r.title).slice(0, 14)),
									r.hard
										? h("span", { style: { color: COLORS.text } }, "硬闸")
										: h("select", {
											value: (rulesData.config && rulesData.config.rules && rulesData.config.rules[r.id] && rulesData.config.rules[r.id].action) || "",
											disabled: savingRule === r.id,
											onChange: (e) => void setOverride(r.id, e.target.value),
											style: { fontSize: "11px", background: "transparent", color: COLORS.text, border: "1px solid " + COLORS.line, borderRadius: "5px" }
										},
											h("option", { value: "" }, "继承"),
											h("option", { value: "block" }, "block"),
											h("option", { value: "warn" }, "warn"),
											h("option", { value: "shadow" }, "shadow"),
											h("option", { value: "off" }, "off")
										)
								)),
								(rulesData.shadowRules || []).length
									? h("div", { style: { marginTop: "6px", color: COLORS.muted, fontSize: "11px" } }, "shadow：" + rulesData.shadowRules.join(" · "))
									: null,
								rulesData.envProbe
									? h("div", { style: { marginTop: "6px", color: COLORS.muted, fontSize: "11px" } },
										"探测：" + Object.keys(rulesData.envProbe).map((k) => {
											const p = rulesData.envProbe[k] || {};
											return k + " " + (p.status || "?") + " 成功" + (p.okStreak || 0) + "/失败" + (p.failStreak || 0) + " " + (p.enabled ? "启用" : "停");
										}).join(" · "))
									: null,
								h("div", { style: { marginTop: "8px", fontSize: "12px", color: COLORS.muted } }, "自定义规则（JSON 数组，id 以 C- 开头）"),
								h("textarea", {
									value: customText,
									onChange: (e) => setCustomText(e.target.value),
									rows: 5,
									spellCheck: false,
									style: { width: "100%", boxSizing: "border-box", fontSize: "11px", fontFamily: "monospace", marginTop: "3px", padding: "4px", border: "1px solid " + COLORS.line, borderRadius: "6px", background: "transparent", color: COLORS.text }
								}),
								h("div", { style: { display: "flex", gap: "6px", marginTop: "4px", flexWrap: "wrap" } },
									h("button", { onClick: () => void saveCustomRules(), style: btnStyle }, "保存自定义规则"),
									h("button", { onClick: () => void trialRules(), style: btnStyle }, "试跑")
								),
								h("textarea", {
									value: trialText,
									onChange: (e) => setTrialText(e.target.value),
									rows: 2,
									spellCheck: false,
									placeholder: '{"name":"write","arguments":{...}}',
									style: { width: "100%", boxSizing: "border-box", fontSize: "11px", fontFamily: "monospace", marginTop: "4px", padding: "4px", border: "1px solid " + COLORS.line, borderRadius: "6px", background: "transparent", color: COLORS.text }
								}),
								trialError ? h("div", { style: { color: COLORS.danger, fontSize: "11px", marginTop: "3px" } }, trialError) : null,
								trialResult
									? h("div", { style: { color: COLORS.muted, fontSize: "11px", marginTop: "3px" } },
										"试跑：" + (trialResult.decision || "") + " · " + (((trialResult.hits || []).map((x) => x.rule + "(" + x.action + ")").concat((trialResult.shadowHits || []).map((x) => x.rule + "(shadow)"))).join(" · ") || "无命中"))
									: null,
								shadowItems && shadowItems.length
									? h("div", { style: { marginTop: "8px" } },
										h("div", { style: { color: COLORS.muted, fontSize: "11px", fontWeight: 600 } }, "shadow 最近 20 条（可标注）"),
										shadowItems.slice(-20).reverse().map((x, i) => h("div", { key: x.callId + x.ruleId + i, style: { display: "flex", alignItems: "center", justifyContent: "space-between", gap: "4px", fontSize: "11px", marginTop: "2px" } },
											h("span", { title: JSON.stringify(x.summary || {}), style: { color: COLORS.muted, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" } },
												(x.ruleId || "") + " · " + (x.tool || "") + " · " + String((x.summary && Array.isArray(x.summary.targets) && x.summary.targets.join(",")) || x.targetClass || "").slice(0, 32)),
											h("span", { style: { display: "inline-flex", gap: "3px", flexShrink: 0 } },
												h("button", { onClick: () => void markOutcome(x.callId, x.ruleId, "confirmed_tp"), style: Object.assign({}, btnStyle, { padding: "1px 5px", fontSize: "10px" }) }, "有用"),
												h("button", { onClick: () => void markOutcome(x.callId, x.ruleId, "confirmed_fp"), style: Object.assign({}, btnStyle, { padding: "1px 5px", fontSize: "10px" }) }, "误报"))))
									)
									: null
							)
							: null
					)
					: null,
				tab === "audit"
					? h("div", { style: { marginTop: "8px", paddingTop: "8px", borderTop: "1px solid " + COLORS.line } },
						!data || !data.audit
							? h("div", { style: { color: COLORS.muted, fontSize: "12px" } }, busy ? "加载中…" : "暂无审计数据")
							: h("div", { style: { fontSize: "11px", color: COLORS.muted } },
								h("div", { style: { fontWeight: 600, color: COLORS.muted } }, "AOI 自动证据校准"),
								h("div", { style: { overflowWrap: "anywhere", marginTop: "2px" } },
									"基准准确率 " + (data.audit.aoi?.baselineAccuracy == null ? "暂无" : data.audit.aoi.baselineAccuracy)
									+ " · 上次校准 " + (data.audit.aoi?.lastCalibratedAt ? new Date(data.audit.aoi.lastCalibratedAt).toLocaleString() : "暂无")
									+ " · 冻结车道 " + ((data.audit.aoi?.frozenRules || []).join("、") || "无")),
								h("div", { style: { fontWeight: 600, color: COLORS.muted, marginTop: "6px" } }, "自动决策记录（最近 20 条）"),
								(data.audit.autoDecisions || []).slice().reverse().map((x, i) => h("div", { key: x.id || i, style: { marginTop: "2px", overflowWrap: "anywhere" } },
									(x.kind || "") + " " + (x.ruleId || "") + " " + (x.fromAction || "") + "→" + (x.toAction || "")
									+ (x.reason ? " · " + x.reason : "") + (x.path ? " · " + x.path : ""))),
								(data.audit.autoDecisions || []).length === 0 ? h("div", { style: { marginTop: "2px" } }, "暂无记录") : null,
								h("div", { style: { fontWeight: 600, color: COLORS.muted, marginTop: "6px" } }, "影子最近命中（最近 20 条）"),
								(data.audit.shadowRecent || []).slice().reverse().map((x, i) => h("div", { key: x.callId + x.ruleId + i, style: { marginTop: "2px", overflowWrap: "anywhere" } },
									x.ruleId + " · " + (x.tool || "") + (x.targets && x.targets.length ? " · " + x.targets.join("、").slice(0, 70) : ""))),
								(data.audit.shadowRecent || []).length === 0 ? h("div", { style: { marginTop: "2px" } }, "暂无记录") : null,
								h("div", { style: { fontWeight: 600, color: COLORS.muted, marginTop: "6px" } }, "聚合摘要（最近 7 天）"),
								data.audit.aggregates && (data.audit.aggregates.days || []).length
									? h("div", null, data.audit.aggregates.days.map((d) => h("div", { key: d.date, style: { marginTop: "2px" } },
										d.date + " · 命中 " + d.hits + " · outcome " + d.outcomes + " · 失败 " + d.failed + "/" + d.total)))
									: h("div", { style: { marginTop: "2px" } }, "暂无聚合"),
								h("div", { style: { fontWeight: 600, color: COLORS.muted, marginTop: "6px" } }, "内部能力写入审计（最近 20 条）"),
								(data.audit.capabilityAudit || []).slice().reverse().map((x, i) => h("div", { key: x.at + i, style: { marginTop: "2px", overflowWrap: "anywhere" } },
									(x.ok ? "✓ " : "✗ ") + (x.moduleId || "") + " " + (x.op || "") + " " + String(x.file || "").split(/[\\/]/).pop() + (x.reason ? "（" + x.reason + "）" : ""))),
								(data.audit.capabilityAudit || []).length === 0 ? h("div", { style: { marginTop: "2px" } }, "暂无写入审计") : null,
								h("div", { style: { fontWeight: 600, color: COLORS.muted, marginTop: "6px" } }, "控制面拒绝 / 内部拒绝（日志最近 20 条）"),
								(data.audit.denied || []).slice().reverse().map((line, i) => h("div", { key: i, style: { marginTop: "2px", overflowWrap: "anywhere" } }, String(line).replace(/^\[[^\]]+\]\s*/, ""))),
								(data.audit.denied || []).length === 0 ? h("div", { style: { marginTop: "2px" } }, "暂无拒绝记录") : null,
								h("div", { style: { marginTop: "6px" } }, "只读展示；自动决策与证据无需人工确认，现有标注按钮仅作可选纠偏。"))
							)
					: null,
				h("div", { style: { marginTop: "8px", color: COLORS.muted, fontSize: "12px" } },
					"数据来自最近 7 天账本；开关和 QQ 通知就在这张卡片上配置。")
			);
		}

		function Dock() {
			const [open, setOpen] = react.useState(false);
			const rootRef = react.useRef(null);

			react.useEffect(() => {
				if (!open) return undefined;
				function onDown(event) {
					if (rootRef.current && !rootRef.current.contains(event.target)) setOpen(false);
				}
				function onKey(event) {
					if (event.key === "Escape") setOpen(false);
				}
				document.addEventListener("mousedown", onDown);
				document.addEventListener("keydown", onKey);
				return () => {
					document.removeEventListener("mousedown", onDown);
					document.removeEventListener("keydown", onKey);
				};
			}, [open]);

			return h("div", { ref: rootRef },
				h("button", {
					onClick: () => setOpen((value) => !value),
					title: "护栏：最近 7 天状态",
					"aria-label": "护栏",
					style: {
						position: "fixed",
						right: "18px",
						bottom: "118px",
						width: "44px",
						height: "44px",
						borderRadius: "50%",
						border: "none",
						cursor: "pointer",
						fontSize: "20px",
						lineHeight: 1,
						display: "flex",
						alignItems: "center",
						justifyContent: "center",
						color: "#fff",
						background: "linear-gradient(135deg, #10b981, #059669)",
						boxShadow: "0 8px 22px rgba(5,150,105,.38)",
						zIndex: 900
					}
				}, "🛡️"),
				open ? h(Card, { onClose: () => setOpen(false) }) : null
			);
		}

		const inject = ["slots"];

		function apply(ctx) {
			ctx.slots.inject("shell.overlay", function () {
				return ctx.slots.register({
					name: "shell.overlay",
					id: "dsh-agent-guard-status",
					order: 21,
					inject: function () { return {}; }
				}, Dock);
			});
		}

		exports.apply = apply;
		exports.inject = inject;
		return module.exports;
	}
});
