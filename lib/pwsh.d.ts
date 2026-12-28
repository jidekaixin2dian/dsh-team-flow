/** The optional pwsh adapter owns its waiter. This plugin never starts or kills a process. */
import type { Context } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';
/** Shared per-session Steer reminder state for the PowerShell and workflow paths. */
export interface SteerReplyLifecycle {
    track: (agent: Agent, messageId: string) => void;
    associateWorkflow: (agent: Agent, messageId: string, jobId: string) => void;
    associatePwsh: (agent: Agent, messageId: string, jobId: string) => void;
    hasPwshJob: (agent: Agent, jobId: string) => boolean;
    takeReminder: (agent: Agent, kind: 'pwsh' | 'workflow', jobId: string) => boolean;
}
export declare function installSteerReplyLifecycle(ctx: Context, pending: (agent: Agent, messageId?: string) => boolean): SteerReplyLifecycle;
/** Respond only to calls from a cooperating host. An unmodified host never emits this event. */
export declare function installPwshPolicy(ctx: Context, setting: unknown, pending: (agent: Agent, messageId?: string) => boolean, shared?: SteerReplyLifecycle): void;
