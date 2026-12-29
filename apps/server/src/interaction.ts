import { newId } from '@harness/protocol';

export interface PendingQuestion {
  id: string;
  sessionId: string;
  toolCallId: string;
  question: string;
  options: string[];
  allowCustom: boolean;
  createdAt: string;
}

interface PendingEntry {
  question: PendingQuestion;
  resolve: (answer: string) => void;
  reject: (err: Error) => void;
}

export type InteractionBrokerEvent =
  | { type: 'asked'; question: PendingQuestion }
  | { type: 'answered'; question: PendingQuestion; answer: string };

/**
 * Live Promise gate for the `ask_user` interaction plugin.
 * Suspends the in-flight agent loop while the frontend renders a structured option card.
 */
export class InteractionBroker {
  private readonly pending = new Map<string, PendingEntry>();
  private readonly listeners = new Set<(event: InteractionBrokerEvent) => void>();

  subscribe(listener: (event: InteractionBrokerEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private notify(event: InteractionBrokerEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // Non-blocking observer isolation
      }
    }
  }

  listAll(): PendingQuestion[] {
    return Array.from(this.pending.values()).map((e) => e.question);
  }

  listBySession(sessionId: string): PendingQuestion[] {
    const out: PendingQuestion[] = [];
    for (const entry of this.pending.values()) {
      if (entry.question.sessionId === sessionId) {
        out.push(entry.question);
      }
    }
    return out;
  }

  ask(
    params: Omit<PendingQuestion, 'id' | 'createdAt'>,
    signal?: AbortSignal,
  ): { question: PendingQuestion; promise: Promise<string> } {
    const question: PendingQuestion = {
      ...params,
      id: newId('q'),
      createdAt: new Date().toISOString(),
    };

    const promise = new Promise<string>((resolve, reject) => {
      const cleanup = () => {
        this.pending.delete(question.id);
        signal?.removeEventListener('abort', onAbort);
      };
      const onAbort = () => {
        cleanup();
        reject(new Error('已取消等待回答'));
      };
      if (signal?.aborted) {
        reject(new Error('已取消等待回答'));
        return;
      }
      signal?.addEventListener('abort', onAbort, { once: true });
      this.pending.set(question.id, {
        question,
        resolve: (answer) => {
          cleanup();
          this.notify({ type: 'answered', question, answer });
          resolve(answer);
        },
        reject: (err) => {
          cleanup();
          reject(err);
        },
      });
      this.notify({ type: 'asked', question });
    });

    return { question, promise };
  }

  answer(questionId: string, answerText: string, expectedSessionId?: string): boolean {
    const entry = this.pending.get(questionId);
    if (!entry) return false;
    if (expectedSessionId && entry.question.sessionId !== expectedSessionId) return false;
    entry.resolve(answerText);
    return true;
  }
}
