import type { DragEvent, ReactNode } from 'react';
import { Upload } from 'lucide-react';

export function WorkbenchShell({
  sidebarOpen,
  onCloseSidebar,
  backgroundLayer,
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
  backgroundLayer?: ReactNode;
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
    <div className="oa-shell-root relative h-screen w-screen overflow-hidden flex bg-white dark:bg-[#111114] text-zinc-900 dark:text-zinc-100 antialiased selection:bg-zinc-900/15 dark:selection:bg-zinc-100/20">
      {backgroundLayer}

      {sidebarOpen && (
        <>
          <div
            onClick={onCloseSidebar}
            className="fixed inset-0 z-30 bg-black/25 backdrop-blur-[1px] md:hidden"
          />
          {sidebar}
        </>
      )}

      <div className="oa-stage-surface relative z-10 flex-1 flex flex-col min-w-0">
        {header}
        <div className="flex-1 flex min-h-0 overflow-hidden">
          <main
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
    </div>
  );
}
