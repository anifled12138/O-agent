import type { DragEvent, ReactNode } from 'react';
import { Upload } from 'lucide-react';

export function WorkbenchShell({
  sidebarOpen,
  onCloseSidebar,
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
    <div className="h-screen w-screen overflow-hidden flex bg-white dark:bg-[#111114] text-zinc-900 dark:text-zinc-100 antialiased selection:bg-indigo-500/20">
      {sidebarOpen && (
        <>
          <div
            onClick={onCloseSidebar}
            className="fixed inset-0 z-30 bg-black/25 backdrop-blur-[1px] md:hidden"
          />
          {sidebar}
        </>
      )}

      <div className="flex-1 flex flex-col min-w-0">
        {header}
        <div className="flex-1 flex min-h-0 overflow-hidden">
          <main
            className="relative flex-1 flex flex-col min-w-0 overflow-y-auto"
            onDragOver={onDragOver}
            onDragLeave={onDragLeave}
            onDrop={onDrop}
          >
            {draggingOver && (
              <div className="absolute inset-3 z-40 rounded-2xl border-2 border-dashed border-indigo-500/80 bg-indigo-50/90 dark:bg-indigo-950/85 backdrop-blur-xs flex flex-col items-center justify-center gap-2 pointer-events-none">
                <Upload className="w-7 h-7 text-indigo-500" />
                <div className="text-sm font-medium text-indigo-700 dark:text-indigo-200">
                  释放文件或截图以附加到当前对话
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
