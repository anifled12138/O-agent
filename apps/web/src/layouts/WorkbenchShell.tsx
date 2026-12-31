import type { DragEvent, ReactNode } from 'react';
import { Upload } from 'lucide-react';
import { ExtensionOutlet } from '../extensions/ExtensionOutlet';

export function WorkbenchShell({
  sidebarOpen,
  onCloseSidebar,
  dark = false,
  backgroundLayer,
  banner,
  sidebar,
  header,
  main,
  rightDrawer,
  draggingOver,
  onDragOver,
  onDragLeave,
  onDrop,
}: {
  sidebarOpen: boolean;
  onCloseSidebar: () => void;
  dark?: boolean;
  backgroundLayer?: ReactNode;
  banner?: ReactNode;
  sidebar: ReactNode;
  header: ReactNode;
  main: ReactNode;
  rightDrawer?: ReactNode;
  draggingOver?: boolean;
  onDragOver?: (e: DragEvent<HTMLDivElement>) => void;
  onDragLeave?: (e: DragEvent<HTMLDivElement>) => void;
  onDrop?: (e: DragEvent<HTMLDivElement>) => void;
}) {
  return (
    <div
      data-oa-region="root"
      className="oa-shell-root relative h-screen w-screen overflow-hidden flex bg-white dark:bg-[#111114] text-zinc-900 dark:text-zinc-100 antialiased selection:bg-zinc-900/15 dark:selection:bg-zinc-100/20"
    >
      {/* Semantic Background Region (host underlay + Open Client Extensions) */}
      <div
        data-oa-region="background"
        className="fixed inset-0 z-0 pointer-events-none overflow-hidden"
      >
        {backgroundLayer}
        <ExtensionOutlet region="background" position="before" dark={dark} />
        <ExtensionOutlet region="background" position="after" dark={dark} />
      </div>

      {sidebarOpen && (
        <>
          <div
            onClick={onCloseSidebar}
            className="oa-overlay-surface fixed inset-x-0 bottom-0 z-30 bg-black/25 backdrop-blur-[1px] md:hidden"
          />
          {sidebar}
        </>
      )}

      <div className="relative z-10 flex-1 flex flex-col min-w-0">
        {banner}
        {header}
        <div className="oa-stage-surface flex-1 flex min-h-0 overflow-hidden">
          <main
            data-oa-region="chat-stage"
            className="relative flex-1 flex flex-col min-w-0 overflow-y-auto"
            onDragOver={onDragOver}
            onDragLeave={onDragLeave}
            onDrop={onDrop}
          >
            {draggingOver && (
              <div className="absolute inset-3 z-40 rounded-2xl border-2 border-dashed border-zinc-400 dark:border-zinc-600 bg-zinc-50/90 dark:bg-zinc-900/90 backdrop-blur-xs flex flex-col items-center justify-center gap-2 pointer-events-none">
                <Upload className="w-6 h-6 text-zinc-700 dark:text-zinc-200" />
                <div className="text-sm font-medium text-zinc-700 dark:text-zinc-200">
                  松开以附加文件
                </div>
              </div>
            )}
            {main}
          </main>
          {rightDrawer}
        </div>
      </div>

      {/* Semantic Overlay Region for floating widgets / clocks / notifications */}
      <div data-oa-region="overlay" className="oa-overlay-surface fixed inset-x-0 bottom-0 z-30 pointer-events-none">
        <ExtensionOutlet region="overlay" position="before" dark={dark} />
        <ExtensionOutlet region="overlay" position="after" dark={dark} />
      </div>
    </div>
  );
}
