import React, { useCallback, useEffect, useState } from "react";
import { ExternalLink, Layers, Shield, Trash2, X, Zap } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Switch } from "@/components/ui/switch";
import { ICON_SIZE, ICON_STROKE } from "@/lib/icons";

export function GroupMeshModal({ open, initialTab = "ask", onClose, api, rCopy = {}, hasConnectorUrl = false, pushToast }) {
  const [tab, setTab] = useState(initialTab || "ask");
  const [loading, setLoading] = useState(false);
  const [questions, setQuestions] = useState([]);
  const [templates, setTemplates] = useState([]);
  const [policy, setPolicy] = useState(null);
  const [policyMd, setPolicyMd] = useState("");
  const [restrictedDefault, setRestrictedDefault] = useState(false);
  const [selectedMap, setSelectedMap] = useState({});
  const [noteMap, setNoteMap] = useState({});
  const [tplName, setTplName] = useState("");
  const [tplEngine, setTplEngine] = useState("auto");
  const [tplModel, setTplModel] = useState("");
  const [tplSandbox, setTplSandbox] = useState("");
  const [tplPolicy, setTplPolicy] = useState("");
  const [tplRestricted, setTplRestricted] = useState(false);

  const loadAll = useCallback(async () => {
    if (!api) return;
    setLoading(true);
    try {
      const [qRes, tRes, pRes] = await Promise.all([
        api.invoke("listPendingQuestions").catch(() => null),
        api.invoke("listBotTemplates").catch(() => null),
        api.invoke("getGlobalPolicy").catch(() => null),
      ]);
      if (Array.isArray(qRes?.questions)) setQuestions(qRes.questions);
      if (Array.isArray(tRes?.templates)) setTemplates(tRes.templates);
      if (pRes?.policy) {
        setPolicy(pRes.policy);
        setPolicyMd(pRes.policy.policyMd || "");
        setRestrictedDefault(Boolean(pRes.policy.defaultRestrictedSandbox));
      }
    } finally {
      setLoading(false);
    }
  }, [api]);

  useEffect(() => {
    if (!open) return;
    setTab(initialTab || "ask");
    void loadAll();
  }, [open, initialTab, loadAll]);

  if (!open) return null;

  const pendingCount = questions.filter((q) => q.status === "pending").length;

  const toggleOption = (q, opt) => {
    setSelectedMap((prev) => {
      const cur = new Set(prev[q.id] || []);
      if (q.multiSelect) {
        if (cur.has(opt)) cur.delete(opt);
        else cur.add(opt);
      } else {
        const had = cur.has(opt);
        cur.clear();
        if (!had) cur.add(opt);
      }
      return { ...prev, [q.id]: Array.from(cur) };
    });
  };

  const handleSubmitAnswer = async (q) => {
    const selectedOptions = selectedMap[q.id] || [];
    const freeText = String(noteMap[q.id] || "").trim();
    if (selectedOptions.length === 0 && !freeText) return;
    const res = await api.invoke("answerPendingQuestion", {
      questionId: q.id,
      selectedOptions,
      freeText,
    });
    if (res?.ok) {
      pushToast?.(rCopy.askWokeToast || "Answer submitted and agent woken");
      await loadAll();
    } else if (res?.error) {
      pushToast?.(res.error, true);
    }
  };

  const handleDismiss = async (q) => {
    await api.invoke("dismissPendingQuestion", { questionId: q.id });
    await loadAll();
  };

  const handleSaveTemplate = async (e) => {
    e.preventDefault();
    if (!tplName.trim()) return;
    const res = await api.invoke("upsertBotTemplate", {
      name: tplName.trim(),
      engine: tplEngine.trim() || "auto",
      defaultModel: tplModel.trim(),
      sandboxRoot: tplSandbox.trim(),
      policyMd: tplPolicy.trim(),
      restrictedSandbox: tplRestricted,
    });
    if (res?.ok) {
      pushToast?.((rCopy.templateSavedToast || "Saved {name}").replace("{name}", tplName.trim()));
      setTplName("");
      setTplModel("");
      setTplSandbox("");
      setTplPolicy("");
      setTplRestricted(false);
      await loadAll();
    } else if (res?.error) {
      pushToast?.(res.error, true);
    }
  };

  const handleDeleteTemplate = async (id) => {
    await api.invoke("deleteBotTemplate", { id });
    await loadAll();
  };

  const handleSavePolicy = async (rotateToken = false) => {
    const res = await api.invoke("saveGlobalPolicy", {
      policyMd,
      defaultRestrictedSandbox: restrictedDefault,
      ...(rotateToken ? { rotateToken: true } : {}),
    });
    if (res?.ok && res.policy) {
      setPolicy(res.policy);
      setPolicyMd(res.policy.policyMd || "");
      setRestrictedDefault(Boolean(res.policy.defaultRestrictedSandbox));
      pushToast?.(rCopy.mePolicySavedToast || "Global policy saved");
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-4"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose?.();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        data-group-mesh-modal="true"
        className="flex h-[min(560px,84vh)] max-h-[84vh] w-full max-w-[660px] flex-col overflow-hidden rounded-[3px] border border-border bg-card text-foreground shadow-xl"
      >
        <div className="hg-hatch flex h-11 shrink-0 items-center justify-between border-b border-border px-4">
          <div className="flex items-center gap-2 font-mono text-[13px] font-semibold">
            <span>[ GROUP MESH ]</span>
            {pendingCount > 0 && (
              <span className="rounded-[2px] bg-[#dfb053] px-1.5 py-0.5 text-[13px] font-bold text-[#16130d]">
                {pendingCount}
              </span>
            )}
          </div>
          <div className="flex items-center gap-2">
            {hasConnectorUrl && (
              <Button
                size="xs"
                variant="outline"
                className="h-8 rounded-[2px] text-[13px]"
                onClick={() => api?.invoke("openWorkbenchTab", { tab: tab === "ask" ? "automation" : "messages" })}
              >
                <ExternalLink size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
                <span>{rCopy.openRoomBtn || "Workbench"}</span>
              </Button>
            )}
            <button
              type="button"
              onClick={onClose}
              aria-label="Close"
              className="inline-flex size-8 items-center justify-center rounded-[2px] border border-border bg-background hover:bg-accent"
            >
              <X size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
            </button>
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-1 border-b border-border bg-muted/40 px-4 py-2">
          {[
            { id: "ask", label: `${rCopy.askInboxTag || "Pending Questions"}${pendingCount > 0 ? ` (${pendingCount})` : ""}`, icon: Zap },
            { id: "templates", label: rCopy.templatesTitle || "Bot Templates", icon: Layers },
            { id: "policy", label: rCopy.mePolicyTag || "Global POLICY.md", icon: Shield },
          ].map((item) => {
            const Icon = item.icon;
            const active = tab === item.id;
            return (
              <button
                key={item.id}
                type="button"
                data-group-mesh-tab={item.id}
                onClick={() => setTab(item.id)}
                className={`inline-flex h-8 items-center gap-1.5 rounded-[2px] border px-3 text-[13px] font-medium tabular-nums transition-colors ${
                  active
                    ? "border-[#dfb053] bg-[#dfb053] text-[#16130d]"
                    : "border-border bg-background text-muted-foreground hover:text-foreground"
                }`}
              >
                <Icon size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
                <span>{item.label}</span>
              </button>
            );
          })}
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto [scrollbar-gutter:stable] p-4">
          {loading && !policy && questions.length === 0 && templates.length === 0 ? (
            <div className="py-8 text-center text-[13px] text-muted-foreground">...</div>
          ) : tab === "ask" ? (
            <div className="flex flex-col gap-3">
              {questions.length === 0 ? (
                <div className="rounded-[2px] border border-dashed border-border p-6 text-center text-[13px] text-muted-foreground">
                  {rCopy.askInboxEmpty || "No pending questions"}
                </div>
              ) : (
                questions.map((q) => {
                  const isPending = q.status === "pending";
                  const curSel = selectedMap[q.id] || [];
                  return (
                    <div
                      key={q.id}
                      className={`flex flex-col gap-2 rounded-[3px] border p-3 ${
                        isPending ? "border-border bg-background shadow-[inset_3px_0_0_#dfb053]" : "border-border bg-muted/30 opacity-80"
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2 text-[13px]">
                        <span className="font-mono font-semibold">@{q.callerAgent || q.engine || "agent"}</span>
                        <span className="rounded-[2px] border border-border px-1.5 py-0.5 text-[13px]">
                          {isPending ? rCopy.askPendingBadge || "Pending" : rCopy.askAnsweredBadge || "Answered"}
                        </span>
                      </div>
                      <div className="text-[14px] font-semibold">{q.title}</div>
                      {q.contextSummary && q.contextSummary !== q.title && (
                        <div className="whitespace-pre-wrap text-[13px] text-muted-foreground">{q.contextSummary}</div>
                      )}
                      {isPending ? (
                        <>
                          {Array.isArray(q.options) && q.options.length > 0 && (
                            <div className="flex flex-wrap gap-1.5">
                              {q.options.map((opt) => {
                                const active = curSel.includes(opt);
                                return (
                                  <button
                                    key={opt}
                                    type="button"
                                    onClick={() => toggleOption(q, opt)}
                                    className={`h-8 rounded-[2px] border px-2.5 text-[13px] font-medium ${
                                      active
                                        ? "border-[#dfb053] bg-[#dfb053] text-[#16130d]"
                                        : "border-border bg-card text-foreground hover:border-foreground/40"
                                    }`}
                                  >
                                    {opt}
                                  </button>
                                );
                              })}
                            </div>
                          )}
                          <Input
                            value={noteMap[q.id] || ""}
                            onChange={(e) => setNoteMap((prev) => ({ ...prev, [q.id]: e.target.value }))}
                            placeholder={rCopy.askFreeTextPlaceholder || "Add note (optional)..."}
                            className="h-8 rounded-[2px] text-[13px]"
                          />
                          <div className="flex items-center gap-2">
                            <Button
                              size="xs"
                              className="h-8 rounded-[2px] bg-[#dfb053] text-[13px] font-semibold text-[#16130d] hover:bg-[#e7bc66]"
                              onClick={() => void handleSubmitAnswer(q)}
                            >
                              {rCopy.askSubmitBtn || "Submit & Wake"}
                            </Button>
                            <Button
                              size="xs"
                              variant="ghost"
                              className="h-8 rounded-[2px] text-[13px]"
                              onClick={() => void handleDismiss(q)}
                            >
                              {rCopy.askDismissBtn || "Dismiss"}
                            </Button>
                            {hasConnectorUrl && (
                              <Button
                                size="xs"
                                variant="outline"
                                className="ml-auto h-8 rounded-[2px] text-[13px]"
                                onClick={() => api?.invoke("openWorkbenchTab", { tab: "automation", questionId: q.id })}
                              >
                                <ExternalLink size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
                              </Button>
                            )}
                          </div>
                        </>
                      ) : (
                        <div className="text-[13px] text-muted-foreground">
                          {[...(q.selectedOptions || []), q.answerText || ""].filter(Boolean).join(" · ")}
                        </div>
                      )}
                    </div>
                  );
                })
              )}
            </div>
          ) : tab === "templates" ? (
            <div className="flex flex-col gap-4">
              <div className="flex flex-col gap-2">
                {templates.length === 0 ? (
                  <div className="rounded-[2px] border border-dashed border-border p-4 text-center text-[13px] text-muted-foreground">
                    {rCopy.emptyTemplates || "No templates yet"}
                  </div>
                ) : (
                  templates.map((tpl) => (
                    <div
                      key={tpl.id}
                      className="flex items-center justify-between gap-2 rounded-[2px] border border-border bg-background px-3 py-2 text-[13px]"
                    >
                      <div className="min-w-0 flex-1">
                        <div className="truncate font-semibold">{tpl.name}</div>
                        <div className="truncate font-mono text-[13px] text-muted-foreground">
                          {tpl.engine || "auto"} · {tpl.restrictedSandbox ? rCopy.meRestrictedSandboxTag || "Read-only Sandbox" : rCopy.meFullCapabilityTag || "POLICY_ACK Full"}
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={() => void handleDeleteTemplate(tpl.id)}
                        className="inline-flex size-8 items-center justify-center rounded-[2px] border border-border hover:border-destructive hover:text-destructive"
                        aria-label="Delete"
                      >
                        <Trash2 size={ICON_SIZE.sm} strokeWidth={ICON_STROKE} />
                      </button>
                    </div>
                  ))
                )}
              </div>

              <form onSubmit={handleSaveTemplate} className="flex flex-col gap-2.5 rounded-[3px] border border-border bg-muted/20 p-3">
                <div className="grid grid-cols-2 gap-2">
                  <Input
                    value={tplName}
                    onChange={(e) => setTplName(e.target.value)}
                    placeholder={rCopy.templateNameLabel || "Template Name"}
                    className="h-8 rounded-[2px] text-[13px]"
                    required
                  />
                  <Input
                    value={tplEngine}
                    onChange={(e) => setTplEngine(e.target.value)}
                    placeholder={rCopy.templateEngineLabel || "Engine (auto/codex/claude)"}
                    className="h-8 rounded-[2px] text-[13px]"
                  />
                  <Input
                    value={tplModel}
                    onChange={(e) => setTplModel(e.target.value)}
                    placeholder={rCopy.templateModelLabel || "Default Model"}
                    className="h-8 rounded-[2px] text-[13px]"
                  />
                  <Input
                    value={tplSandbox}
                    onChange={(e) => setTplSandbox(e.target.value)}
                    placeholder={rCopy.templateSandboxLabel || "Workspace Root"}
                    className="h-8 rounded-[2px] text-[13px]"
                  />
                </div>
                <Textarea
                  value={tplPolicy}
                  onChange={(e) => setTplPolicy(e.target.value)}
                  placeholder={rCopy.templatePolicyLabel || "POLICY.md"}
                  rows={3}
                  className="rounded-[2px] font-mono text-[13px]"
                />
                <div className="flex items-center justify-between gap-2">
                  <label className="flex items-center gap-2 text-[13px]">
                    <Switch checked={tplRestricted} onCheckedChange={setTplRestricted} />
                    <span>{rCopy.meRestrictedSandboxTag || "Read-only Sandbox"}</span>
                  </label>
                  <Button
                    type="submit"
                    size="xs"
                    className="h-8 rounded-[2px] bg-[#dfb053] text-[13px] font-semibold text-[#16130d] hover:bg-[#e7bc66]"
                  >
                    {rCopy.addTemplateBtn || "Save Template"}
                  </Button>
                </div>
              </form>
            </div>
          ) : (
            <div className="flex flex-col gap-3">
              <div className="flex items-center gap-2 text-[13px]">
                <span className="text-muted-foreground">{rCopy.mePolicyTokenLabel || "POLICY_ACK"}</span>
                <code className="flex-1 truncate rounded-[2px] border border-border bg-muted/50 px-2 py-1 font-mono text-[13px]">
                  {policy?.policyAckToken || "—"}
                </code>
                <Button size="xs" variant="outline" className="h-8 rounded-[2px] text-[13px]" onClick={() => void handleSavePolicy(true)}>
                  {rCopy.mePolicyRotateBtn || "Rotate"}
                </Button>
              </div>
              <Textarea
                value={policyMd}
                onChange={(e) => setPolicyMd(e.target.value)}
                rows={7}
                className="rounded-[2px] font-mono text-[13px]"
              />
              <div className="flex items-center justify-between gap-3">
                <label className="flex items-center gap-2 text-[13px]">
                  <Switch checked={restrictedDefault} onCheckedChange={setRestrictedDefault} />
                  <span>{rCopy.meRestrictedSandboxLabel || "Restricted read-only sandbox"}</span>
                </label>
                <Button
                  size="xs"
                  className="h-8 shrink-0 rounded-[2px] bg-[#dfb053] text-[13px] font-semibold text-[#16130d] hover:bg-[#e7bc66]"
                  onClick={() => void handleSavePolicy(false)}
                >
                  {rCopy.mePolicySaveBtn || "Save Policy"}
                </Button>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
