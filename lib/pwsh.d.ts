/** The optional pwsh adapter owns its waiter. This plugin never starts or kills a process. */
import type { Context } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';
/** Respond only to calls from a cooperating host. An unmodified host never emits this event. */
export declare function installPwshPolicy(ctx: Context, setting: unknown, pending: (agent: Agent, messageId?: string) => boolean): void;
