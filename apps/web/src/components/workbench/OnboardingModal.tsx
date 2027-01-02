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
      data-oa-overlay-surface="onboarding"
      className="oa-overlay-surface fixed inset-x-0 bottom-0 z-50 flex items-center justify-center p-4 bg-black/45 backdrop-blur-[2px]"
      onClick={onClose}
    >
      <div
        className="w-full max-w-lg rounded-2xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-[#16161a] shadow-2xl overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="px-6 py-4 border-b border-zinc-100 dark:border-zinc-800 flex items-center justify-between">
          <div className="flex items-center gap-2 text-sm font-semibold">
            <Sparkles className="w-4 h-4 text-zinc-500" />
            <span>快速开始</span>
          </div>
          <button data-oa-tip="" aria-label="关闭引导"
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
                <KeyRound className="w-4 h-4 text-zinc-500" />
                <span>连接模型</span>
              </div>
              <p>
                支持 DeepSeek、OpenAI、Anthropic、Gemini 与本机 Ollama / LM Studio，密钥加密存储于本地。
              </p>
              {hasProviders ? (
                <div className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-zinc-100 dark:bg-zinc-800 text-zinc-800 dark:text-zinc-200 font-medium">
                  <CheckCircle2 className="w-4 h-4 text-emerald-600 dark:text-emerald-400" />
                  已配置可用模型
                </div>
              ) : (
                <button
                  type="button"
                  onClick={() => {
                    onClose();
                    onGoSettings();
                  }}
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-zinc-900 hover:bg-zinc-800 dark:bg-zinc-100 dark:hover:bg-zinc-200 text-white dark:text-zinc-900 font-medium"
                >
                  配置模型
                  <ArrowRight className="w-3.5 h-3.5" />
                </button>
              )}
            </div>
          )}

          {step === 1 && (
            <div className="space-y-3 text-xs leading-6 text-zinc-600 dark:text-zinc-300">
              <div className="flex items-center gap-2 text-sm font-medium text-zinc-900 dark:text-zinc-100">
                <Shield className="w-4 h-4 text-zinc-500" />
                <span>默认权限</span>
              </div>
              <div className="space-y-2">
                {PERMISSION_PROFILES.map(value => (
                  <button
                    key={value}
                    type="button"
                    onClick={() => onChangePermission(value)}
                    className={`w-full text-left rounded-xl border p-3 transition ${
                      defaultPermission === value
                        ? 'border-zinc-900 dark:border-zinc-100 bg-zinc-50 dark:bg-zinc-900'
                        : 'border-zinc-200 dark:border-zinc-800 hover:bg-zinc-50 dark:hover:bg-zinc-900/60'
                    }`}
                  >
                    <div className="font-medium text-zinc-900 dark:text-zinc-100">{permissionLabels[value]}</div>
                    <div className="text-[11px] mt-0.5 text-zinc-500 dark:text-zinc-400">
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
                <Globe className="w-4 h-4 text-zinc-500" />
                <span>快捷操作</span>
              </div>
              <ul className="space-y-2">
                <li className="rounded-xl bg-zinc-50 dark:bg-zinc-900/80 px-3 py-2">
                  <strong className="text-zinc-900 dark:text-zinc-100">@ 与 /</strong> 引用文件技能，或 <code className="font-mono">/diff</code>、<code className="font-mono">/browser</code> 展开面板。
                </li>
                <li className="rounded-xl bg-zinc-50 dark:bg-zinc-900/80 px-3 py-2">
                  <strong className="text-zinc-900 dark:text-zinc-100">Ctrl + K</strong> 快速搜索命令与切换会话。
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
                className="px-3.5 py-1.5 rounded-lg bg-zinc-900 hover:bg-zinc-800 dark:bg-zinc-100 dark:hover:bg-zinc-200 text-white dark:text-zinc-900 font-medium"
              >
                开始
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
