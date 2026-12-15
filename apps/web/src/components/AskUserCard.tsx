import { useState } from 'react';
import { HelpCircle, Send } from 'lucide-react';
import type { PendingQuestion } from '../api';

export function AskUserCard({
  question,
  onAnswer,
}: {
  question: PendingQuestion;
  onAnswer: (questionId: string, answer: string) => Promise<void>;
}) {
  const [custom, setCustom] = useState('');
  const [submitting, setSubmitting] = useState(false);

  async function submit(val: string) {
    const clean = val.trim();
    if (!clean || submitting) return;
    setSubmitting(true);
    try {
      await onAnswer(question.id, clean);
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="rounded-2xl border border-indigo-200 dark:border-indigo-500/40 bg-indigo-50/50 dark:bg-indigo-950/25 p-4 space-y-3">
      <div className="flex items-start gap-2.5">
        <HelpCircle className="w-4 h-4 text-indigo-600 dark:text-indigo-400 shrink-0 mt-0.5" />
        <div className="space-y-1 min-w-0">
          <div className="text-xs font-semibold text-indigo-900 dark:text-indigo-200">
            助手需要你的确认
          </div>
          <div className="text-sm text-zinc-800 dark:text-zinc-100 leading-relaxed">
            {question.question}
          </div>
        </div>
      </div>

      {question.options.length > 0 && (
        <div className="flex flex-wrap gap-2 pl-6">
          {question.options.map((opt) => (
            <button
              key={opt}
              type="button"
              disabled={submitting}
              onClick={() => void submit(opt)}
              className="px-3 py-1.5 rounded-xl border border-indigo-200 dark:border-indigo-500/40 bg-white dark:bg-zinc-900 text-xs font-medium text-zinc-800 dark:text-zinc-100 hover:border-indigo-500 hover:bg-indigo-50 dark:hover:bg-indigo-950/50 disabled:opacity-40 transition"
            >
              {opt}
            </button>
          ))}
        </div>
      )}

      {question.allowCustom && (
        <div className="flex items-center gap-2 pl-6">
          <input
            value={custom}
            onChange={(e) => setCustom(e.target.value)}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || e.keyCode === 229) return;
              if (e.key === 'Enter' && custom.trim()) {
                e.preventDefault();
                void submit(custom);
              }
            }}
            placeholder="或直接输入你的自定义回复…"
            className="flex-1 rounded-xl border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-950 px-3 py-1.5 text-xs focus:outline-none focus:border-indigo-500"
          />
          <button
            type="button"
            disabled={submitting || !custom.trim()}
            onClick={() => void submit(custom)}
            className="inline-flex items-center gap-1 px-3 py-1.5 rounded-xl bg-zinc-900 dark:bg-zinc-100 text-white dark:text-zinc-900 text-xs font-medium disabled:opacity-40"
          >
            <Send className="w-3 h-3" />
            回复
          </button>
        </div>
      )}
    </div>
  );
}
