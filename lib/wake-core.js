/** Capability-based plugin compatibility layer. Does not alter installed files. */
import { installPwshPolicy } from './pwsh.js';
import { validateJsonSchemaValue } from '@deepseek-ai/dsh-tools';
import { HarnessError } from '@deepseek-ai/dsh-llm';
import { TOOL_ABORTED } from '@deepseek-ai/dsh-tools';
function isLeadAgent(ctx, agent) {
    const teams = ctx.agentTeams;
    if (typeof teams?.tryMembership === 'function')
        return teams.tryMembership(agent)?.role === 'lead';
    try {
        const subagents = ctx.get?.('subagents')
            ?? ctx.subagents;
        return typeof subagents?.rootOf === 'function' ? subagents.rootOf(agent) === agent : false;
    }
    catch {
        return false;
    }
}
const STEER_WAKE_CODE = 'TEAM_FLOW_RC2_STEER';
const PLUGIN_DISABLED_CODE = 'TEAM_FLOW_RC2_DISABLED';
const WORKFLOW_DEFERRED = 'TEAM_FLOW_WORKFLOW_DEFERRED';
const WORKFLOW_REPLY_REQUIRED = 'TEAM_FLOW_WORKFLOW_REPLY_REQUIRED';
function admittedTool(ctx, exec, agent) {
    const tools = ctx.tools;
    return 'definition' in exec
        ? exec.definition
        : 'executable' in tools && typeof tools.executable === 'function'
            ? tools.executable(exec.name, agent, 'toolSet' in exec ? exec.toolSet : undefined)
            : undefined;
}
function canDeferForegroundWorkflow(ctx, exec, agent, pendingSteer) {
    const args = exec.arguments;
    // A nested tool error can unwind run_code and abort its in-flight siblings.
    if (exec.parent !== undefined || exec.signal.aborted || !args || typeof args !== 'object'
        || ('run_in_background' in args && args.run_in_background !== false)
        || !pendingSteer)
        return false;
    const workflow = admittedTool(ctx, exec, agent);
    if (!workflow?.output.schema.oneOf?.some(branch => branch.properties?.kind?.const === 'foreground'
        && ['kind', 'runId', 'agentsStarted', 'result'].every(field => branch.required?.includes(field)))
        || validateJsonSchemaValue(workflow.parameters, args, 'arguments').length)
        return false;
    return true;
}
// Recheck without consuming output. A completed workflow must remain collectable
// even if it settled between the Steer and the model's next tool call.
function canDeferJobWait(ctx, exec, agent, id) {
    const args = exec.arguments;
    if (exec.parent !== undefined || exec.signal.aborted || args?.job_id !== id || args.wait !== true)
        return false;
    const timeout = args.timeout_ms;
    if (timeout !== undefined && (typeof timeout !== 'number' || !Number.isFinite(timeout) || timeout <= 0))
        return false;
    const tool = admittedTool(ctx, exec, agent);
    const jobSchema = tool?.output.schema.properties?.job?.properties;
    if (!tool || !jobSchema?.id || !jobSchema.kind || !jobSchema.status
        || validateJsonSchemaValue(tool.parameters, args, 'arguments').length)
        return false;
    try {
        const jobs = ctx.get?.('jobs');
        const job = jobs?.get(id, agent.id);
        return job?.id === id && job.owner === agent.id && job.kind === 'workflow' && job.status === 'running';
    }
    catch {
        return false;
    }
}
function makeAbortResult(source) {
    return {
        isError: true,
        error: { message: 'tool call aborted', info: { name: 'AbortError', code: TOOL_ABORTED } },
        content: [{ type: 'text', text: 'Error: tool call aborted' }],
        ...(source.additionalContexts ? { additionalContexts: source.additionalContexts } : {}),
    };
}
function makeDisabledResult(source) {
    const message = 'Team Flow plugin disabled during this wait; teammates keep running.';
    return {
        isError: true,
        error: { message, info: { name: 'PluginDisabledError', code: PLUGIN_DISABLED_CODE } },
        content: [{ type: 'text', text: message }],
        ...(source.additionalContexts ? { additionalContexts: source.additionalContexts } : {}),
    };
}
function makeSteerWakeResult(source) {
    return {
        isError: false,
        value: { timedOut: false, reason: 'user-steer' },
        content: [],
        ...(source.additionalContexts ? { additionalContexts: source.additionalContexts } : {}),
    };
}
export function installSteerWake(ctx, observe, workflowToolName = 'workflow', foregroundPwsh = 'background') {
    const diagnostics = { active: 0, wakes: 0, decorated: 0, disabled: false };
    const receipts = new WeakMap();
    const replies = new WeakMap();
    const entries = new Map();
    const controllers = new Set();
    const flights = new Set();
    const record = (event, fields = {}) => observe?.(event, fields);
    const pendingSteer = (agent) => {
        const ids = receipts.get(agent);
        if (ids?.size && Array.isArray(agent.inbox.nextStep))
            return agent.inbox.nextStep.find(message => ids.has(message.id));
        return undefined;
    };
    const attach = (agent) => {
        if (entries.has(agent) || diagnostics.disabled)
            return;
        const original = agent.steer;
        // Unknown delivery shapes preserve the native method and disable wake.
        const descriptor = Object.getOwnPropertyDescriptor(agent, 'steer');
        if (typeof original !== 'function' || !Array.isArray(agent.inbox.nextStep) || typeof agent.whenIdle !== 'function'
            || (descriptor ? !descriptor.configurable : !Object.isExtensible(agent))) {
            ctx.logger.warn('DSH Team Flow: unsupported Agent delivery contract; wake disabled for this Agent');
            return;
        }
        const wrapper = function (message) {
            if (this !== agent || diagnostics.disabled || message?.source?.kind !== 'user' || typeof message.id !== 'string')
                return original.call(this, message);
            let ids = receipts.get(agent);
            if (!ids) {
                ids = new Set();
                receipts.set(agent, ids);
            }
            const alreadyPending = ids.has(message.id);
            ids.add(message.id);
            try {
                return original.call(this, message);
            }
            catch (error) {
                if (!alreadyPending)
                    ids.delete(message.id);
                throw error;
            }
        };
        Object.defineProperty(agent, 'steer', { value: wrapper, configurable: true, writable: true });
        let restored = false;
        const entry = { restore: () => {
                if (restored)
                    return;
                restored = true;
                // Do not overwrite a later decorator installed by someone else.
                if (agent.steer === wrapper) {
                    if (descriptor)
                        Object.defineProperty(agent, 'steer', descriptor);
                    else
                        Reflect.deleteProperty(agent, 'steer');
                }
                receipts.delete(agent);
                replies.delete(agent.session);
                diagnostics.decorated--;
            } };
        entries.set(agent, entry);
        diagnostics.decorated++;
    };
    installPwshPolicy(ctx, foregroundPwsh, (agent, id) => {
        const ids = receipts.get(agent);
        if (diagnostics.disabled || !ids?.size || !isLeadAgent(ctx, agent))
            return false;
        return id === undefined ? agent.inbox.nextStep.some(message => ids.has(message.id)) : ids.has(id);
    });
    ctx.on('agent/created', ({ agent }) => { attach(agent); });
    ctx.on('agent/disposed', ({ agent }) => {
        const entry = entries.get(agent);
        entry?.restore();
        entries.delete(agent);
    });
    ctx.on('agent/inbox/claimed', ({ agent, message }) => receipts.get(agent)?.delete(message.id));
    ctx.on('agent/inbox/discarded', ({ agent, message }) => {
        receipts.get(agent)?.delete(message.id);
        if (replies.get(agent.session)?.steerId === message.id)
            replies.delete(agent.session);
    });
    // Observe the native wait result. Only a real, still-pending Steer can
    // establish a reply obligation, never a timeout, Queue or plain inject.
    ctx.on('tools/result', (exec, result) => {
        const agent = exec.agent;
        if (diagnostics.disabled || !agent || exec.name !== 'job_output' || exec.parent !== undefined
            || exec.signal.aborted || result.isError)
            return;
        const steer = pendingSteer(agent);
        if (!steer || !isLeadAgent(ctx, agent))
            return;
        const args = exec.arguments;
        const job = result.value?.job;
        if (args?.wait !== true || !job?.id || job.id !== args.job_id || job.kind !== 'workflow' || job.status !== 'running')
            return;
        replies.set(agent.session, { jobId: job.id, steerId: steer.id, delivered: false });
    });
    ctx.on('session/event', (session, event) => {
        const reply = replies.get(session);
        if (!reply)
            return;
        if (event.type === 'user/message' && event.data.id === reply.steerId)
            reply.delivered = true;
        // The assistant message is committed before tool dispatch, including
        // when an answer and a new wait share a single model response.
        if (event.type === 'turn/end' || (reply.delivered && event.type === 'assistant/message'
            && event.data.message.content.some(block => block.type === 'text' && block.text.trim())))
            replies.delete(session);
    });
    const triggers = new Map();
    ctx.on('agent/inbox/inserted', ({ agent, message }) => {
        if (!receipts.get(agent)?.has(message.id))
            return;
        record('compat/steer-inserted', { id: message.id });
        for (const trigger of triggers.get(agent) ?? [])
            trigger();
    });
    ctx.on('tools/execute', async (exec, next) => {
        const agent = exec.agent;
        if (diagnostics.disabled || !agent)
            return await next();
        if (exec.name === 'job_output') {
            const reply = replies.get(agent.session);
            if (!reply?.delivered || !isLeadAgent(ctx, agent) || !canDeferJobWait(ctx, exec, agent, reply.jobId))
                return await next();
            // One correction per Steer. Never trap a model in a retry loop.
            replies.delete(agent.session);
            const message = 'Wait deferred. The workflow is still running. Reply to the latest user Steer in visible text before waiting again. Resume the same job if needed. Do not restart it.';
            record('compat/workflow-reply-required');
            return { isError: true, error: { message, info: { name: 'WorkflowReplyRequiredError', code: WORKFLOW_REPLY_REQUIRED } },
                content: [{ type: 'text', text: message }] };
        }
        const teams = ctx.agentTeams;
        const legacyWait = exec.name === 'wait_agent' && typeof teams?.tryMembership === 'function';
        if ((!legacyWait && exec.name !== workflowToolName) || !isLeadAgent(ctx, agent))
            return await next();
        if (!legacyWait) {
            if (!canDeferForegroundWorkflow(ctx, exec, agent, !!pendingSteer(agent)))
                return await next();
            const message = 'Foreground workflow was deferred before starting. Process the pending user Steer before deciding whether to run it.';
            record('compat/workflow-deferred');
            return { isError: true, error: { message, info: { name: 'WorkflowDeferredError', code: WORKFLOW_DEFERRED } },
                content: [{ type: 'text', text: message }] };
        }
        if (typeof teams?.listMembers !== 'function')
            return await next();
        if (!teams.listMembers(agent).some(member => member.id !== agent.id && ['running', 'provisioning'].includes(member.status)))
            return await next();
        const definition = ctx.tools.get('wait_agent', agent);
        if (!definition || validateJsonSchemaValue(definition.output.schema, { timedOut: false, reason: 'user-steer' }, 'value').length) {
            ctx.logger.warn('DSH Team Flow: unsupported wait result contract; preserving native wait');
            return await next();
        }
        const controller = new AbortController(), caller = exec.signal;
        const reason = new HarnessError('This single wait ended because user Steer is pending; teammates keep running.', STEER_WAKE_CODE);
        const trigger = () => {
            if (diagnostics.disabled || caller.aborted || controller.signal.aborted || !pendingSteer(agent))
                return;
            diagnostics.wakes++;
            controller.abort(reason);
            record('compat/wake');
        };
        let group = triggers.get(agent);
        if (!group) {
            group = new Set();
            triggers.set(agent, group);
        }
        group.add(trigger);
        controllers.add(controller);
        diagnostics.active++;
        exec.signal = AbortSignal.any([caller, controller.signal]);
        const flight = (async () => {
            try {
                const body = next();
                trigger();
                const result = await body;
                if (caller.aborted)
                    return makeAbortResult(result);
                // Plugin disposal ends this wait, without acknowledging a Steer.
                if (diagnostics.disabled && controller.signal.aborted)
                    return makeDisabledResult(result);
                if (!result.isError || controller.signal.reason !== reason || result.error.info?.code !== STEER_WAKE_CODE)
                    return result;
                return makeSteerWakeResult(result);
            }
            finally {
                group.delete(trigger);
                if (!group.size)
                    triggers.delete(agent);
                controllers.delete(controller);
                exec.signal = caller;
                diagnostics.active--;
                record('compat/settled', { ...diagnostics });
            }
        })();
        flights.add(flight);
        try {
            return await flight;
        }
        finally {
            flights.delete(flight);
        }
    });
    ctx.effect(() => async () => {
        diagnostics.disabled = true;
        for (const controller of controllers)
            controller.abort(new HarnessError('Team Flow plugin disabled', PLUGIN_DISABLED_CODE));
        triggers.clear();
        for (const entry of entries.values())
            entry.restore();
        // Await the bodies, without abandoning a promise or cancelling an Agent/teammate.
        await Promise.allSettled(flights);
        entries.clear();
    });
    for (const agent of ctx.agents.list())
        attach(agent);
    return { diagnostics };
}
