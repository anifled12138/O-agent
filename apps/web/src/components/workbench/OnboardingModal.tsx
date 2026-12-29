import { useState } from 'react';
import { ArrowRight, CheckCircle2, Globe, KeyRound, Shield, Sparkles, X } from 'lucide-react';
import { PERMISSION_PROFILES, permissionLabels, permissionDescriptions, type PermissionProfile } from '../../api';

export function OnboardingModal({
  open,
  hasProviders,
  defaultPermission,
  onChangePermission,
  onGoSettings,
  onClose,
}: {
  open: boolean;
  hasProviders: boolean;
  defaultPermission: PermissionProfile;
  onChangePermission: (profile: PermissionProfile) => void;
  onGoSettings: () => void;
  onClose: () => void;
}) {
  const [step, setStep] = useState(0);
  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/45 backdrop-blur-[2px]"
      onClick={onClose}
    >
      <div
        className="w-full max-w-lg rounded-2xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-[#16161a] shadow-2xl overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="px-6 py-4 border-b border-zinc-100 dark:border-zinc-800 flex items-center justify-between">
          <div className="flex items-center gap-2 text-sm font-semibold">
            <Sparkles className="w-4 h-4 text-indigo-500" />
            <span>欢迎使用 O-Agent 任务工作台</span>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1 rounded-lg text-zinc-400 hover:text-zinc-800 dark:hover:text-zinc-100"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="px-6 py-5 space-y-4">
          {/* Step indicators */}
          <div className="flex items-center gap-2 text-[11px] font-medium">
            {['连接模型', '权限边界', '黄金闭环'].map((label, i) => (
              <button
                key={label}
                type="button"
                onClick={() => setStep(i)}
                className={`px-2.5 py-1 rounded-full transition ${
                  step === i
                    ? 'bg-zinc-900 text-white dark:bg-zinc-100 dark:text-zinc-900'
                    : 'bg-zinc-100 dark:bg-zinc-800 text-zinc-500'
                }`}
              >
                {i + 1}. {label}
              </button>
            ))}
          </div>

          {step === 0 && (
            <div className="space-y-3 text-xs leading-6 text-zinc-600 dark:text-zinc-300">
              <div className="flex items-center gap-2 text-sm font-medium text-zinc-900 dark:text-zinc-100">
                <KeyRound className="w-4 h-4 text-indigo-500" />
                <span>第一步：接入你的大模型 API 或本机模型</span>
              </div>
              <p>
                支持 DeepSeek、OpenAI、Anthropic、Gemini 以及本机 Ollama / LM Studio / vLLM。密钥采用 AES-256-GCM 加密保存在本地 SQLite 中。
              </p>
              {hasProviders ? (
                <div className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-emerald-500/10 text-emerald-700 dark:text-emerald-300 font-medium">
                  <CheckCircle2 className="w-4 h-4" />
                  已检测到可用模型配置，可以直接开始对话
                </div>
              ) : (
                <button
                  type="button"
                  onClick={() => {
                    onClose();
                    onGoSettings();
                  }}
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white font-medium"
                >
                  前往配置模型密钥
                  <ArrowRight className="w-3.5 h-3.5" />
                </button>
              )}
            </div>
          )}

          {step === 1 && (
            <div className="space-y-3 text-xs leading-6 text-zinc-600 dark:text-zinc-300">
              <div className="flex items-center gap-2 text-sm font-medium text-zinc-900 dark:text-zinc-100">
                <Shield className="w-4 h-4 text-emerald-500" />
                <span>第二步：选择默认工具执行权限</span>
              </div>
              <div className="space-y-2">
                {PERMISSION_PROFILES.map(value => (
                  <button
                    key={value}
                    type="button"
                    onClick={() => onChangePermission(value)}
                    className={`w-full text-left rounded-xl border p-3 transition ${
                      defaultPermission === value
                        ? value === 'full_auto'
                          ? 'border-amber-500 bg-amber-50 dark:bg-amber-950/40'
                          : 'border-indigo-500 bg-indigo-50/60 dark:bg-indigo-500/10'
                        : 'border-zinc-200 dark:border-zinc-800 hover:bg-zinc-50 dark:hover:bg-zinc-900'
                    }`}
                  >
                    <div className="font-medium text-zinc-900 dark:text-zinc-100">{permissionLabels[value]}</div>
                    <div className={`text-[11px] mt-0.5 ${value === 'full_auto' ? 'text-amber-800 dark:text-amber-300' : 'text-zinc-500'}`}>
                      {permissionDescriptions[value]}
                    </div>
                  </button>
                ))}
              </div>
            </div>
          )}

          {step === 2 && (
            <div className="space-y-3 text-xs leading-6 text-zinc-600 dark:text-zinc-300">
              <div className="flex items-center gap-2 text-sm font-medium text-zinc-900 dark:text-zinc-100">
                <Globe className="w-4 h-4 text-sky-500" />
                <span>第三步：用快捷键驾驭极简工作台</span>
              </div>
              <ul className="space-y-2">
                <li className="rounded-xl bg-zinc-50 dark:bg-zinc-900/80 px-3 py-2">
                  <strong className="text-zinc-900 dark:text-zinc-100">输入 @ 与 /</strong> — 在对话框直接引用工作区文件、技能和经验知识，或输入 <code className="font-mono">/diff</code>、<code className="font-mono">/browser</code> 快速展开右侧面板。
                </li>
                <li className="rounded-xl bg-zinc-50 dark:bg-zinc-900/80 px-3 py-2">
                  <strong className="text-zinc-900 dark:text-zinc-100">按 Ctrl + K</strong> — 随时唤起全局命令面板，秒切会话、抽屉面板和契约预览模式。
                </li>
                <li className="rounded-xl bg-zinc-50 dark:bg-zinc-900/80 px-3 py-2">
                  <strong className="text-zinc-900 dark:text-zinc-100">按需展开右侧工作台</strong> — 日常保持干净对话流，需要时展开变更审阅、实时浏览器、并发子代理与演进洞察。
                </li>
              </ul>
            </div>
          )}
        </div>

        <div className="px-6 py-3.5 border-t border-zinc-100 dark:border-zinc-800 flex items-center justify-between text-xs">
          <button type="button" onClick={onClose} className="text-zinc-400 hover:text-zinc-700 dark:hover:text-zinc-200">
            稍后再看
          </button>
          <div className="flex items-center gap-2">
            {step > 0 && (
              <button
                type="button"
                onClick={() => setStep((s) => s - 1)}
                className="px-3 py-1.5 rounded-lg border border-zinc-200 dark:border-zinc-700 text-zinc-700 dark:text-zinc-200"
              >
                上一步
              </button>
            )}
            {step < 2 ? (
              <button
                type="button"
                onClick={() => setStep((s) => s + 1)}
                className="px-3.5 py-1.5 rounded-lg bg-zinc-900 dark:bg-zinc-100 text-white dark:text-zinc-900 font-medium"
              >
                下一步
              </button>
            ) : (
              <button
                type="button"
                onClick={onClose}
                className="px-3.5 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white font-medium"
              >
                开始使用
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
