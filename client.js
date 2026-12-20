/**
 * dsh-session-account-router —— client 半包（自足版）。
 *
 * 唯一 UI：会话账号选择器，挂在 conversation.input.right（session-scoped，
 * 宿主按会话渲染，切会话自动切换状态）。每个会话显示：
 *   🔒 账号名  = 本会话已绑定（记这个账号的账）
 *   🌐 全局·名 = 跟随全局账号池
 * 下拉列出全部账号 + 积分，点选即绑定，再点解除。
 *
 * 数据全部走本插件 host 半包的路由（/bindings、/accounts）——不读 window API，
 * 不依赖任何其它模块的加载顺序。
 */
window.__ModuleLoader__.load({
  id: 'dsh-session-account-router',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const { useState, useEffect, useRef, useCallback } = React;

    const BINDINGS_ROUTE = '/plugins/dsh-session-account-router/bindings';
    const ACCOUNTS_ROUTE = '/plugins/dsh-session-account-router/accounts';

    /**
     * The two routes this router serves. Mirrors the host half exactly: the
     * provider id the model picker writes decides the region, never a guess.
     */
    const REGION_BY_PROVIDER = { workbuddy: 'cn', 'workbuddy-global': 'global' };
    const REGION_LABEL = { cn: '国内', global: '国际' };

    const C = {
      border: 'var(--dsw-alias-border-l1)',
      text: 'var(--dsw-alias-label-primary)',
      muted: 'var(--dsw-alias-label-secondary)',
      brand: 'var(--dsw-alias-brand-primary)',
      overlay: 'var(--dsw-alias-bg-overlay)',
      error: 'var(--dsw-alias-state-error-primary)',
    };

    function shortName(name) {
      return String(name || '').replace(/[（(][^）)]*[）)]/g, '').trim() || String(name || '');
    }

    // 账本时间：小时补零，宽度稳定（"12日 09:33" 与 "12日 10:33" 等宽）
    function fmtTime(at) {
      if (at === undefined || at === null) return '';
      const d = new Date(at);
      return `${d.getDate()}日 ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
    }

    // 失败类型 → 中文标签。
    //
    // 全部取自 dsh-connect-workbuddy 自己的中文文案表（lib/client.js 里
    // `outcomeText` / `failoverReasonText` 引用的那些 `row.*` 键），不是我们
    // 自造的翻译。上游怎么称呼一个失败，本插件就怎么称呼它——两个面板对同一
    // 件事说同一个词，用户才不会以为是两种不同的故障。
    //
    // 长句（`row.probeChannelRejected` 这类 88 字的）只取上游自己的短版
    // （`...Short`），完整句子进 tooltip，原文一字不改。
    function kindText(outcome) {
      const o = String(outcome || '');
      // 上游 probe outcome 枚举 → 上游中文短标签
      const upstream = {
        'ok': '可用',
        'rate-limited': '被限流',
        'model-busy': '模型繁忙',
        'out-of-credit': '积分耗尽',
        'credential-rejected': '凭据失效',
        // 以下四个上游词超过结果列 84px 上限（99/88/88/88px）。主行保留上游
        // 语义但收短，完整原句由 kindTitle 放进 tooltip——不是另造分类。
        'account-restricted': '账号受限',
        'channel-rejected': '网关拦截',
        'not-found': '模型已下线',
        'unavailable': '连不上上游',
        'failed': '测试失败',
      };
      if (upstream[o] !== undefined) return upstream[o];

      // 上游 failover 的 kind 词（我们自己账本里写的，来自 onAccountFailure）
      const failover = {
        'soft_rate': '被限流',
        'hard_credit': '积分耗尽',
        'session_dead': '登录已失效',
        'policy_reject': '策略拒绝',
        'server': '上游异常',
        'client': '请求被拒',
        'gateway_auth': '网关拒绝',
        'transport': '连不上上游',
        'timeout': '超时',
        'soft-rate': '被限流',
        'hard-credit': '积分耗尽',
      };
      if (failover[o] !== undefined) return failover[o];

      if (o === '') return '';

      // 带括号补充的合成类型（如「空响应（上游未返回内容）」）：括号内是解释，
      // 主行只留前半段，全文进 tooltip。
      const short = o.replace(/[（(][^）)]*[）)]/g, '').trim();
      if (short !== '' && short !== o && short.length <= 12) return short;

      // 上游有时把整句英文错误当 outcome 写进来（108 字符）。归到上游自己的
      // 分类词上，而不是我们另造一个。
      if (o.length > 12) {
        if (/image|offload/i.test(o)) return '图片超限';
        if (/channel|gateway|11128/i.test(o)) return '网关拦的是提示词';
        if (/reject/i.test(o)) return '请求被上游拒绝';
        if (/rate|limit|429/i.test(o)) return '被限流';
        if (/credit|quota|402/i.test(o)) return '积分耗尽';
        if (/auth|credential|401|403/i.test(o)) return '凭据失效';
        if (/timeout|timed out/i.test(o)) return '超时';
        if (/transport|network|fetch|连不上/i.test(o)) return '连不上上游';
        if (/空响应|empty response/i.test(o)) return '空响应';
        return '上游异常';
      }
      return o;
    }

    // 恢复时间：用上游自己的措辞（`row.remainingMinutes/Hours/Days` →
    // 「约 N 分钟后 / 约 N 小时后 / 约 N 天后」，`row.remainingImminent` →
    // 「即将恢复」）。上游没给 retryAtMs 就不显示，不猜。
    function retryText(retryAtMs) {
      if (typeof retryAtMs !== "number" || retryAtMs <= 0) return '';
      const deltaMin = Math.round((retryAtMs - Date.now()) / 60000);
      if (deltaMin <= 0) return '即将恢复';
      if (deltaMin < 60) return `约 ${deltaMin} 分钟后`;
      const hours = Math.round(deltaMin / 60);
      if (hours < 24) return `约 ${hours} 小时后`;
      return `约 ${Math.round(hours / 24)} 天后`;
    }

    // 上游的完整原句，只用于 tooltip。
    //
    // 主行放短标签（见 kindText），悬停时给读者上游自己那句话——一字不改。
    // 长句优先用上游的 `*Short` 之外的完整版，因为 tooltip 有空间。
    function kindTitle(f) {
      const raw = String(f.message || f.outcome || '');
      const o = String(f.outcome || '');
      const full = {
        'channel-rejected': '网关拦的是提示词本身，不是这个账号——某条 system 消息的开头命中了它的第三方 agent 过滤，换账号或换区域都会得到同一个答案',
        'credential-rejected': 'WorkBuddy 拒绝了这个账号的 token——请重新登录或换一个账号',
        'account-restricted': '账号被上游限制使用',
        'unavailable': '连不上上游——上游没有给出可用答复',
        'not-found': '上游不认识这个模型',
        'model-busy': '该模型当前负载较高 · 不是账号被限流——换账号没用，建议等待约 1 分钟或切换模型',
        'policy_reject': 'WorkBuddy 服务端按内容策略拒绝了这次请求——重新登录无效；可在桌面端验证或切换区域/账号',
      };
      const parts = [];
      if (full[o] !== undefined) parts.push(full[o]);
      else if (raw !== '' && raw !== o) parts.push(raw);
      const retry = retryText(f.retryAtMs);
      if (retry !== '') parts.push(retry);
      return parts.length > 0 ? parts.join(' · ') : raw;
    }

    function SessionAccountPicker(props) {
      const sessionId = typeof props.sessionId === 'string' ? props.sessionId : '';
      // Model gate. The host hands every `conversation.input.right` occupant a
      // `useProjection` seat; `modelSelection` is what the model picker writes and
      // what the next request will use, so the pill cannot disagree with the model
      // actually in effect. `next` outranks `lastUsed` because a selection that has
      // landed but not been sent is still what the composer shows.
      //
      // Both workbuddy routes count, and the provider also decides WHICH REGION
      // the pill is about: `workbuddy` → cn, `workbuddy-global` → global. Any
      // other provider (trae / doubao / …) draws nothing AND starts no fetch loop.
      //
      // Vision Router swaps the session to a `<provider>-vision` twin; strip
      // exactly ONE suffix so the twin maps back to its source route.
      //
      // Hosts that do not provide the seat (older shells) keep the previous
      // behaviour rather than hiding the pill everywhere.
      const useProjection = typeof props.useProjection === 'function' ? props.useProjection : null;
      const projection = useProjection === null ? undefined : useProjection('modelSelection');
      const selectedProvider = (() => {
        const raw = (projection && (projection.next || projection.lastUsed)) || null;
        const provider = raw && typeof raw.provider === 'string' ? raw.provider : '';
        if (provider === '') return '';
        return provider.endsWith('-vision') ? provider.slice(0, -7) : provider;
      })();
      const region = REGION_BY_PROVIDER[selectedProvider];
      // Hosts without the seat keep the old behaviour (cn) rather than hiding
      // the pill everywhere.
      const active = useProjection === null ? true : region !== undefined;
      const scoped = region === undefined ? 'cn' : region;
      const [open, setOpen] = useState(false);
      const [tab, setTab] = useState('accounts'); // 'accounts' | 'log'
      const [accounts, setAccounts] = useState(null);
      const [serving, setServing] = useState(null);
      const [bound, setBound] = useState(undefined); // undefined=unknown, ''=none, id=bound
      const [busy, setBusy] = useState(false);
      const [error, setError] = useState(null);
      const [rlog, setRlog] = useState(null); // 失败记录（按账号分组）
      // 账本里展开了哪些账号（账号 id → true）。只影响显示，不参与请求。
      const [expanded, setExpanded] = useState({});
      const rootRef = useRef(null);

      // withCredits=true fans out to the official per-account credits route
      // (one upstream read PER account). Only the OPEN panel asks for it; the
      // background roster poll must not, or every open session multiplies those
      // reads and each one can get a gateway 401 that makes the official store
      // drop that account from its roster until the host restarts.
      const loadAccounts = useCallback(async (withCredits) => {
        try {
          const url = ACCOUNTS_ROUTE + '?region=' + scoped + (withCredits === true ? '&credits=1' : '');
          const res = await fetch(url, { credentials: 'same-origin' });
          const doc = res.ok ? await res.json() : null;
          if (doc !== null && doc.ok === true) {
            // A roster-only answer carries no credits; keep the last known
            // figure so the pill does not flicker to "—" between panel opens.
            // Only within the SAME region: ids can coincide across realms
            // (same uin) while the balances are unrelated.
            setAccounts((prev) => {
              const sameRegion = Array.isArray(prev) && prev.length > 0 && prev[0] && prev[0].region === scoped;
              const known = new Map((sameRegion ? prev : [])
                .filter((a) => a && a.credits !== undefined)
                .map((a) => [a.id, a.credits]));
              return (Array.isArray(doc.accounts) ? doc.accounts : []).map((a) => ({
                ...a,
                region: scoped,
                credits: a.credits !== undefined ? a.credits : known.get(a.id),
              }));
            });
            setServing({ id: doc.servingId, name: doc.servingName });
            setError(null);
          } else {
            setAccounts([]);
            setError(doc !== null ? doc.error : 'HTTP error');
          }
        } catch (failure) {
          setAccounts([]);
          setError(String(failure && failure.message || failure));
        }
      }, [scoped]);

      // binding for THIS session; re-read when session changes
      useEffect(() => {
        if (!active) return undefined;
        if (sessionId === '') {
          setBound(undefined);
          return undefined;
        }
        let live = true;
        const read = async () => {
          try {
            const res = await fetch(BINDINGS_ROUTE + '?region=' + scoped + '&sessionId=' + encodeURIComponent(sessionId), {
              credentials: 'same-origin',
            });
            const doc = res.ok ? await res.json() : null;
            if (live) setBound(doc !== null && typeof doc.accountId === 'string' ? doc.accountId : '');
          } catch (failure) {
            if (live) setBound('');
          }
        };
        void read();
        return () => {
          live = false;
        };
      }, [sessionId, active, scoped]);

      // Roster poll. While the panel is OPEN we also refresh credits (the
      // official card does the same, and only then). While it is closed we read
      // the account list ONLY — no per-account upstream fan-out.
      // Inactive (another provider selected) starts no loop at all.
      useEffect(() => {
        if (!active) return undefined;
        void loadAccounts(open);
        const timer = setInterval(() => void loadAccounts(open), open ? 20000 : 60000);
        return () => clearInterval(timer);
      }, [open, loadAccounts, active]);

      // 账本：读取官方插件已经记录的失败，不在这里维护第二份副本
      const loadLog = useCallback(async () => {
        if (sessionId === '') return;
        try {
          // `region=all`: the ledger is a diagnostic for the whole install, so it
          // shows both regions at once, each row labelled. The accounts tab stays
          // scoped to the region the current model belongs to.
          const res = await fetch(BINDINGS_ROUTE + '?region=all&sessionId=' + encodeURIComponent(sessionId) + '&log=1', {
            credentials: 'same-origin',
          });
          const doc = res.ok ? await res.json() : null;
          if (doc !== null && doc.ok === true && Array.isArray(doc.failures)) setRlog(doc.failures);
        } catch (failure) {
          // keep the previous log
        }
      }, [sessionId]);
      useEffect(() => {
        if (active && open && tab === 'log') void loadLog();
      }, [open, tab, loadLog, active]);

      // Leaving the workbuddy route must not leave a panel hanging open.
      useEffect(() => {
        if (!active) setOpen(false);
      }, [active]);

      // Switching region switches the whole account list; drop the other
      // region's rows immediately so the panel never shows a stale roster.
      useEffect(() => {
        setAccounts(null);
        setBound(undefined);
      }, [scoped]);

      // close on outside click / Escape
      useEffect(() => {
        if (!open) return undefined;
        const onDown = (event) => {
          if (rootRef.current !== null && !rootRef.current.contains(event.target)) setOpen(false);
        };
        const onKey = (event) => {
          if (event.key === 'Escape') setOpen(false);
        };
        document.addEventListener('mousedown', onDown, true);
        document.addEventListener('keydown', onKey);
        return () => {
          document.removeEventListener('mousedown', onDown, true);
          document.removeEventListener('keydown', onKey);
        };
      }, [open]);

      const bindTo = async (accountId) => {
        if (sessionId === '' || busy) return;
        setBusy(true);
        setError(null);
        try {
          const res = await fetch(BINDINGS_ROUTE, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            credentials: 'same-origin',
            body: JSON.stringify({ sessionId, accountId, region: scoped }),
          });
          const doc = await res.json().catch(() => null);
          if (!res.ok || doc === null || doc.ok !== true) {
            throw new Error(String((doc !== null && doc.error) || 'HTTP ' + res.status));
          }
          setBound(accountId === '' ? '' : accountId);
          setOpen(false);
          void loadAccounts();
        } catch (failure) {
          setError(String(failure && failure.message || failure));
        } finally {
          setBusy(false);
        }
      };

      const boundAccount = bound !== undefined && bound !== '' && accounts !== null
        ? accounts.find((row) => row.id === bound) || null
        : null;
      const isBound = bound !== undefined && bound !== '';
      const creditsOf = (id) => {
        if (accounts === null) return undefined;
        const hit = accounts.find((row) => row.id === id);
        return hit !== undefined && typeof hit.credits === 'number' ? hit.credits.toFixed(0) : undefined;
      };
      const shownId = isBound ? bound : serving !== null ? serving.id : undefined;
      const shown = isBound
        ? (boundAccount !== null ? shortName(boundAccount.name) : bound.slice(0, 8))
        : serving !== null ? shortName(serving.name) : 'WB';
      const shownCredits = shownId !== undefined ? creditsOf(shownId) : undefined;
      const shownFull = shownCredits !== undefined ? shown + ' · ' + shownCredits : shown;
      // The region rides on the pill itself: with two routes live, "全局·" alone
      // would be ambiguous (it means "follow the pool", not "the global region").
      const regionTag = REGION_LABEL[scoped] + '·';
      const label = sessionId === '' ? null : regionTag + (isBound ? '🔒 ' : '池·') + shownFull;

      // Another provider is selected: draw nothing. This seat is a `list`, so
      // returning null really removes the cell (unlike a `single` seat, where a
      // component returning null still leaves its wrapper behind).
      if (!active) return null;

      if (label === null) {
        return h('span', {
          ref: rootRef,
          style: { fontSize: '11px', color: C.muted, padding: '0 6px', whiteSpace: 'nowrap' },
        }, regionTag + 'WB');
      }

      return h(
        'span',
        { ref: rootRef, style: { position: 'relative', display: 'inline-flex', alignItems: 'center' } },
        h(
          'button',
          {
            type: 'button',
            onClick: () => setOpen(!open),
            title: isBound
              ? '本会话已绑定「' + shown + '」；点击更换或解除'
              : '本会话跟随全局账号池（当前计费：' + shown + '）；点击可绑定本会话专用账号',
            'aria-haspopup': 'listbox',
            'aria-expanded': open,
            style: {
              border: '1px solid ' + (isBound ? C.brand : 'transparent'),
              borderRadius: '999px', background: 'transparent',
              color: isBound ? C.brand : C.muted,
              font: 'inherit', fontSize: '11px', padding: '1px 8px',
              cursor: 'pointer', whiteSpace: 'nowrap',
            },
          },
          label,
        ),
        open ? h(
          'div',
          {
            role: 'listbox',
            style: {
              // Widened for the region column. It is a fixed, centred overlay
              // independent of the composer, and it closes on selection, so the
              // extra width costs no permanent layout. `min()` clamps it on a
              // narrow window instead of overflowing the viewport.
              position: 'fixed', bottom: '44px', left: '50%', transform: 'translateX(-50%)',
              zIndex: 90, width: 'min(700px, calc(100vw - 24px))',
              padding: '12px', borderRadius: '12px',
              border: '1px solid ' + C.border, background: C.overlay,
              color: C.text, boxShadow: '0 8px 28px rgba(0,0,0,0.28)',
              maxHeight: '55vh', overflowY: 'auto', fontSize: '12px',
              // 兜底：无论上面哪一列算错，都不允许横向撑出面板。
              // 纵向滚动留给 maxHeight，横向一律裁掉。
              overflowX: 'hidden', boxSizing: 'border-box',
            },
          },
          h('div', { style: { display: 'flex', alignItems: 'center', gap: '6px', padding: '0 4px 6px' } },
            h('button', {
              type: 'button',
              onClick: () => setTab('accounts'),
              style: {
                fontWeight: 600, fontSize: '11px', font: 'inherit',
                color: tab === 'accounts' ? C.text : C.muted,
                background: 'transparent', border: '0', cursor: 'pointer',
                borderBottom: tab === 'accounts' ? '2px solid ' + C.brand : '2px solid transparent',
                padding: '1px 4px',
              },
            }, '账号'),
            h('button', {
              type: 'button',
              onClick: () => setTab('log'),
              style: {
                fontWeight: 600, fontSize: '11px', font: 'inherit',
                color: tab === 'log' ? C.text : C.muted,
                background: 'transparent', border: '0', cursor: 'pointer',
                borderBottom: tab === 'log' ? '2px solid ' + C.brand : '2px solid transparent',
                padding: '1px 4px',
              },
            }, '账本'),
            // Which region this panel is about. The accounts tab is scoped to the
            // current model's route; the ledger deliberately spans both.
            h('span', {
              style: {
                marginLeft: 'auto', fontSize: '10px', color: C.muted,
                whiteSpace: 'nowrap', flex: '0 0 auto',
              },
            }, tab === 'log' ? '两区合并' : REGION_LABEL[scoped] + '版'),
          ),
          tab === 'log' ? null
          : accounts === null
            ? h('div', { style: { padding: '4px 8px', color: C.muted, fontSize: '11px' } }, '读取中…')
            : accounts.length === 0
              ? h('div', { style: { padding: '4px 8px', color: C.error, fontSize: '11px' } }, error !== null ? '读取失败：' + error : '没有可用的 WorkBuddy 账号')
              : accounts.map((row) => {
                  const isThis = bound === row.id;
                  const isServing = serving !== null && serving.id === row.id;
                  const credit = typeof row.credits === 'number' ? row.credits.toFixed(2) : '—';
                  return h(
                    'button',
                    {
                      key: row.id,
                      type: 'button',
                      role: 'option',
                      'aria-selected': isThis,
                      disabled: busy,
                      onClick: () => void bindTo(isThis ? '' : row.id),
                      title: isThis ? '点击解除绑定，回到跟随全局' : '把本会话固定到这个账号计费',
                      style: {
                        display: 'flex', alignItems: 'center', gap: '8px', width: '100%',
                        padding: '6px 8px', border: '0', borderRadius: '8px',
                        background: isThis ? 'color-mix(in srgb, currentColor 10%, transparent)' : 'transparent',
                        color: 'inherit', font: 'inherit', textAlign: 'left',
                        cursor: busy ? 'default' : 'pointer',
                      },
                    },
                    h('span', {
                      style: {
                        width: '7px', height: '7px', borderRadius: '50%', flex: '0 0 auto',
                        background: isThis ? C.brand : isServing ? C.brand : C.border,
                        opacity: isServing && !isThis ? 0.5 : 1,
                      },
                    }),
                    h('span', { style: { flex: '1 1 auto', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } },
                      shortName(row.name)),
                    h('span', { style: { color: C.muted, fontVariantNumeric: 'tabular-nums', flex: '0 0 auto' } }, credit),
                    isThis ? h('span', { style: { color: C.brand, fontSize: '10px', flex: '0 0 auto' } }, '🔒')
                      : isServing ? h('span', { style: { color: C.muted, fontSize: '10px', flex: '0 0 auto' } }, '全局')
                      : null,
                  );
                }),
          tab === 'log' ? h(
            'div',
            { style: { padding: '2px 0' } },
            rlog === null
              ? h('div', { style: { padding: '4px 8px', color: C.muted, fontSize: '11px' } }, '读取中…')
              : (() => {
                  // 账本按「账号」分行，模型是账号下的一层明细。
                  // 账号是用户思考的单位，也是缓存分片的单位；模型只是「哪一发失败」的细节。
                  // 后端已按 (账号, 模型) 去重并把同一账号折成一行，这里只负责渲染与展开。
                  const rows = [...rlog]
                    .filter((entry) => Array.isArray(entry.failures) ? entry.failures.length > 0
                      : entry.outcome && entry.outcome !== 'ok')
                    .sort((a, b) => (b.atMs ?? 0) - (a.atMs ?? 0));
                  if (rows.length === 0) {
                    return h('div', { style: { padding: '4px 8px', color: C.muted, fontSize: '11px' } }, '还没有记录到任何失败——一切正常');
                  }
                  return rows.map((entry) => {
                    const id = String(entry.accountId || '');
                    // The merged view can carry the SAME account id twice (one row
                    // per region), so every React key and expand toggle must be
                    // region-qualified or the two rows would share state.
                    const rowRegion = entry.region === 'global' ? 'global' : 'cn';
                    const rowKey = rowRegion + '|' + id;
                    const failures = Array.isArray(entry.failures) ? entry.failures : [];
                    const models = [];
                    for (const f of failures) {
                      const m = String(f.modelId || '').trim();
                      if (m !== '' && models.indexOf(m) === -1) models.push(m);
                    }
                    const multi = models.length > 1;
                    const open = expanded[rowKey] === true;
                    // Only borrow a display name from the roster when it is the
                    // SAME region's roster; the other region's names are unrelated.
                    const hit = accounts !== null && scoped === rowRegion
                      ? accounts.find((r) => r.id === id)
                      : undefined;
                    const accountShort = entry.accountName
                      ? shortName(entry.accountName)
                      : hit !== undefined ? shortName(hit.name) : id.slice(0, 8);
                    // 主行显示最新那条失败的模型与结果；多模型时后面给可展开箭头。
                    const newest = failures[0] || { outcome: entry.outcome || '', atMs: entry.atMs ?? 0, modelId: '' };
                    const modelCell = models.length === 0 ? '' : (multi ? models.length + ' 个模型' : models[0]);

                    const line = (f, indent) => {
                      const t = fmtTime(f.atMs);
                      const kind = kindText(f.outcome);
                      const retry = retryText(f.retryAtMs);
                      return h('div', {
                        style: {
                          display: 'flex', alignItems: 'baseline', gap: '6px',
                          // 关键：显式 width + boxSizing，子项才有据可依地收缩。
                          // 只写 width:'100%' 时，flex 子项的 flex-basis:auto 会取
                          // 内容原始宽度，长错误直接把行撑出面板。
                          width: '100%', boxSizing: 'border-box',
                          padding: indent ? '2px 8px 2px 22px' : '4px 8px',
                          fontSize: indent ? '10px' : '11px',
                          borderBottom: '1px solid ' + C.border,
                        },
                      },
                        indent
                          ? h('span', {
                              style: {
                                color: C.muted, flex: '0 1 96px', minWidth: 0, maxWidth: '96px',
                                overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
                              },
                              title: String(f.modelId || ''),
                            }, String(f.modelId || '（未记录模型）'))
                          : null,
                        h('span', {
                          style: {
                            // flex-basis:0 而不是 auto —— 这样宽度由「剩余空间」
                            // 决定，而不是由这串文字本身决定。
                            color: '#c47f00', flex: '1 1 0', minWidth: 0,
                            overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
                          },
                          title: f.message || f.outcome || '',
                        }, kind),
                        retry ? h('span', { style: { color: '#c47f00', opacity: 0.85, flex: '0 0 auto', whiteSpace: 'nowrap' } }, retry) : null,
                        h('span', { style: { color: C.muted, fontVariantNumeric: 'tabular-nums', flex: '0 0 auto', whiteSpace: 'nowrap' } }, t),
                      );
                    };

                    return h('div', { key: rowKey, style: { display: 'flex', flexDirection: 'column', width: '100%' } },
                      // 主行：账号名 + 模型（或模型数）+ 最新结果 + 时间 + 展开箭头
                      h('div', {
                        style: {
                          display: 'flex', alignItems: 'baseline', gap: '6px',
                          width: '100%', boxSizing: 'border-box',
                          padding: '4px 8px', fontSize: '11px',
                          borderBottom: multi && open ? 'none' : '1px solid ' + C.border,
                          cursor: multi ? 'pointer' : 'default',
                        },
                        ...(multi ? { onClick: () => setExpanded((prev) => ({ ...prev, [rowKey]: !open })) } : {}),
                      },
                        // 区域：独立一列，放在最前。两区合并视图里这是唯一能分清
                        // 「国内号」和「国际号」的字段——账号名和 id 都可能撞。
                        h('span', {
                          style: {
                            flex: '0 0 34px', width: '34px', fontSize: '10px',
                            color: rowRegion === 'global' ? C.brand : C.muted,
                            whiteSpace: 'nowrap', overflow: 'hidden',
                          },
                          title: rowRegion === 'global' ? '国际版 workbuddy-global' : '国内版 workbuddy',
                        }, REGION_LABEL[rowRegion]),
                        // 账号：固定上限、可缩、超出省略
                        h('span', {
                          style: {
                            flex: '0 1 88px', minWidth: 0, maxWidth: '88px', fontWeight: 600,
                            overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
                          },
                          title: accountShort,
                        }, accountShort),
                        // 模型：吃掉剩余空间（flex-basis:0），绝不参与撑宽
                        h('span', {
                          style: {
                            flex: '1 1 0', minWidth: 0, color: C.muted,
                            overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
                          },
                          title: modelCell,
                        }, modelCell),
                        // 结果：同样是 flex-basis:0 的一档，但给个最小可读宽度
                        h('span', {
                          style: {
                            color: '#c47f00', flex: '0 1 84px', minWidth: '52px', maxWidth: '84px',
                            overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', textAlign: 'right',
                          },
                          title: multi ? models.join(', ') : (newest.message || newest.outcome || ''),
                        }, kindText(newest.outcome)),
                        retryText(newest.retryAtMs)
                          ? h('span', { style: { color: '#c47f00', opacity: 0.85, flex: '0 0 auto', whiteSpace: 'nowrap' } }, retryText(newest.retryAtMs))
                          : null,
                        h('span', { style: { color: C.muted, fontVariantNumeric: 'tabular-nums', flex: '0 0 auto', whiteSpace: 'nowrap' } }, fmtTime(newest.atMs)),
                        multi ? h('span', { style: { color: C.muted, flex: '0 0 auto', width: '10px', textAlign: 'center' } }, open ? '▾' : '▸') : null,
                      ),
                      // 展开后：每个模型一行
                      multi && open ? failures.map((f, i) => h('div', { key: rowKey + '|' + i }, line(f, true))) : null,
                    );
                  });
            })()) : null,
          h('div', { style: { padding: '4px 8px 0', fontSize: '10px', color: C.muted, borderTop: '1px solid ' + C.border, marginTop: '4px', display: 'flex', alignItems: 'center', justifyContent: 'space-between' } },
            h('span', null, '未绑定 = 跟随全局账号池'),
            isBound
              ? h('button', {
                  type: 'button',
                  disabled: busy,
                  onClick: () => void bindTo(''),
                  title: '解除本会话绑定，回到跟随全局账号池',
                  style: {
                    border: '1px solid ' + C.border, borderRadius: '999px', background: 'transparent',
                    color: C.muted, font: 'inherit', fontSize: '10px', padding: '1px 8px',
                    cursor: busy ? 'default' : 'pointer', whiteSpace: 'nowrap',
                  },
                }, '解除本会话绑定')
              : null,
          ),
        ) : null,
      );
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        let disposePicker = null;
        try {
          disposePicker = ctx.slots.inject('conversation.input.right', (sessionId) =>
            ctx.slots.register(
              {
                name: 'conversation.input.right',
                id: 'dsh-session-account-router-picker',
                order: 3,
                inject: (sid) => ({ sessionId: typeof sid === 'string' ? sid : '' }),
              },
              SessionAccountPicker,
            ),
          );
        } catch (error) {
          console.error('[dsh-session-account-router] picker failed to register:', error);
        }
        try {
          ctx.effect(() => () => {
            if (disposePicker !== null) {
              try {
                disposePicker();
              } catch (error) {
                // 忽略
              }
              disposePicker = null;
            }
          });
        } catch (error) {
          // 老宿主没有 effect 钩子时忽略
        }
      },
    };
  },
});
