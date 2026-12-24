// DSH supplies React and the form store. No additional browser runtime.
window.__ModuleLoader__.load({
  id: 'dsh-team-flow-continuous',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const ns = 'dsh-team-flow-continuous'
    const copy = {
      zh: {
        nav: '前台插话',
        title: '插话时如何处理前台 PowerShell 命令',
        detail: '需要启用配套的 PowerShell 适配模块。未启用时仍会等待原命令。排队消息、后台任务和队友不受影响。',
        options: [
          ['background', '转到后台继续', '主代理先读消息，再决定是否停止。命令可能继续下载或写入文件。'],
          ['stop', '停止当前命令', '先停止命令，再处理插话。已写入的内容不会自动撤销。'],
        ],
        error: '保存失败，请检查当前选项后重试。', saving: '正在保存…', ready: '自动保存，下次插话生效。', locked: '当前设置不可用。',
      },
      en: {
        nav: 'PowerShell Steer',
        title: 'On Steer during a foreground PowerShell command',
        detail: 'Requires the companion PowerShell adapter. Without it the original wait continues. Queued messages, background jobs and teammates are unaffected.',
        options: [
          ['background', 'Continue in background', 'Let the lead read the message and decide whether to stop. Downloads and writes can continue.'],
          ['stop', 'Stop the command', 'Stop first, then read the message. Partial changes may remain.'],
        ],
        error: 'Save failed. Check the selection and retry.', saving: 'Saving…', ready: 'Saved automatically for the next Steer.', locked: 'Setting unavailable.',
      },
    }
    const text = language => String(language).startsWith('zh') ? copy.zh : copy.en

    function Panel({ useShellSteer, useLocale, changeMode }) {
      const snapshot = useShellSteer(s => s)
      const t = text(useLocale(s => s.active))
      const [busy, setBusy] = React.useState(false)
      const [failed, setFailed] = React.useState(false)
      const group = React.useId()
      const mode = snapshot.value?.foregroundPwsh
      const ready = snapshot.status === 'ready' && snapshot.writable && !!mode
      async function select(next) {
        if (!ready || busy || next === mode) return
        setBusy(true)
        setFailed(false)
        try { setFailed(!await changeMode(next, snapshot.revision)) }
        catch { setFailed(true) }
        finally { setBusy(false) }
      }
      return h('section', { style: { maxWidth: 680, padding: '12px 0', color: 'inherit', lineHeight: 1.55 } },
        h('fieldset', { disabled: busy || !ready, style: { border: 0, padding: 0, margin: 0, minWidth: 0 } },
          h('legend', { style: { fontWeight: 600, fontSize: 15 } }, t.title),
          h('p', { style: { fontSize: 13, opacity: 0.8, margin: '6px 0 12px' } }, t.detail),
          ...t.options.map(([value, title, detail]) => h('label', {
            key: value,
            style: {
              display: 'flex', gap: 10, alignItems: 'baseline', borderRadius: 10, padding: 12, marginBottom: 8,
              border: '1px solid ' + (mode === value ? 'currentColor' : 'rgba(128,128,128,.35)'),
              cursor: ready ? 'pointer' : 'default',
            },
          }, h('input', { type: 'radio', name: group, value, checked: mode === value, onChange: () => select(value) }),
          h('span', null, h('strong', null, title), h('span', { style: { display: 'block', fontSize: 13, opacity: 0.8 } }, detail))))),
        h('div', { role: failed ? 'alert' : 'status', style: { fontSize: 12 } },
          failed ? t.error : busy ? t.saving : ready ? t.ready : t.locked))
    }

    return {
      inject: ['slots', 'configForms', 'locale'],
      apply(ctx) {
        if (typeof ctx.configForms.whileServed !== 'function') return
        const form = ctx.configForms.get(ns)
        const hook = { getSnapshot: () => form.getSnapshot(), subscribe: fn => form.subscribe(fn) }
        const inject = () => ({
          hooks: { shellSteer: hook, locale: ctx.locale },
          changeMode: (value, revision) => form.mutate([{ op: 'set', path: ['foregroundPwsh'], value }], revision),
        })
        for (const options of [
          { name: 'settings.section', id: ns, order: 41, label: () => text(ctx.locale.getSnapshot().active).nav },
          { name: 'plugins.bundle.config', key: ns },
        ]) {
          ctx.effect(() => ctx.configForms.whileServed([ns], () =>
            ctx.slots.inject(options.name, () => ctx.slots.register({ ...options, inject }, Panel))))
        }
      },
    }
  },
})
