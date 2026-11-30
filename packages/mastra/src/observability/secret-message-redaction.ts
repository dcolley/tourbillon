import type {
  ProcessLLMRequestArgs,
  ProcessOutputResultArgs,
  ProcessToolResultArgs,
  Processor,
  ProcessorMessageResult,
} from '@mastra/core/processors';
import { redactOutboundSecrets } from './secret-value-redaction';

/**
 * #100: Keep secret values out of the model prompt and out of messages Mastra persists.
 *
 * Tool results are redacted in place (the agent loop commits that same object) and, when
 * the invocation is already on the message list, replaced there too. `processLLMRequest`
 * scrubs the prompt actually sent to the model, including recalled history. `processOutputResult`
 * runs before Memory saves, so a secret that still sits on a message is removed first.
 */
export class SecretMessageRedactionProcessor implements Processor<'tourbillon-secret-redaction'> {
  readonly id = 'tourbillon-secret-redaction' as const;
  readonly name = 'Secret message redaction';

  processLLMRequest({ prompt }: ProcessLLMRequestArgs): { prompt: ProcessLLMRequestArgs['prompt'] } | undefined {
    const next = redactOutboundSecrets(prompt);
    if (next === prompt) return undefined;
    return { prompt: next };
  }

  processToolResult(args: ProcessToolResultArgs): ReturnType<NonNullable<Processor['processToolResult']>> {
    const redacted = redactOutboundSecrets(args.result);
    if (redacted === args.result) return undefined;
    // The agent loop commits this same object. Overwrite it so a tool that is not yet
    // on the message list still hands the model and the stored message a clean result.
    overwriteContents(args.result, redacted);
    args.messageList.updateToolInvocation({
      type: 'tool-invocation',
      toolInvocation: {
        state: 'result',
        toolCallId: args.toolCallId,
        toolName: args.toolName,
        args: args.args as Record<string, unknown>,
        result: redacted,
      },
    });
    return args.messageList;
  }

  processOutputResult({ messages, messageList }: ProcessOutputResultArgs): ProcessorMessageResult {
    for (const message of messages) {
      const content = (message as { content?: unknown }).content;
      const next = redactOutboundSecrets(content);
      if (next !== content) (message as { content?: unknown }).content = next;
    }
    return messageList;
  }
}

export function createSecretMessageRedactionProcessor(): SecretMessageRedactionProcessor {
  return new SecretMessageRedactionProcessor();
}

/** Replace the contents of a plain object or array so holders of the original reference see the redaction. */
function overwriteContents(target: unknown, source: unknown): void {
  if (Array.isArray(target) && Array.isArray(source)) {
    target.splice(0, target.length, ...source);
    return;
  }
  if (!isMutableRecord(target) || !isMutableRecord(source)) return;
  for (const key of Object.keys(target)) delete target[key];
  Object.assign(target, source);
}

function isMutableRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}
