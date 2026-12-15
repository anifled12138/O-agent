import { useMemo } from 'react';
import {
  ReactFlow,
  Background,
  Controls,
  Handle,
  Position,
  MarkerType,
  type Node,
  type Edge,
  type NodeProps,
} from '@xyflow/react';
import {
  CheckCircle2,
  XCircle,
  Clock,
  ShieldAlert,
  RotateCcw,
  GitBranch,
  Cpu,
  BookmarkCheck,
} from 'lucide-react';
import type { DAGGraph, DAGNode } from '../api';

type CustomNodeData = {
  dagNode: DAGNode;
  selected: boolean;
  onSelect: (node: DAGNode) => void;
};

const STATUS_STYLE: Record<string, { border: string; badge: string; label: string }> = {
  succeeded: {
    border: 'border-emerald-500/50 bg-emerald-950/20',
    badge: 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30',
    label: '已验证',
  },
  running: {
    border: 'border-indigo-400/70 bg-indigo-950/30 shadow-[0_0_24px_rgba(99,102,241,0.22)]',
    badge: 'bg-indigo-500/20 text-indigo-300 border-indigo-500/40',
    label: '执行中',
  },
  blocked_approval: {
    border: 'border-amber-400/70 bg-amber-950/25 shadow-[0_0_24px_rgba(245,158,11,0.18)]',
    badge: 'bg-amber-500/20 text-amber-300 border-amber-500/40',
    label: '待审批',
  },
  failed: {
    border: 'border-rose-500/60 bg-rose-950/25',
    badge: 'bg-rose-500/20 text-rose-300 border-rose-500/40',
    label: '失败',
  },
  superseded: {
    border: 'border-zinc-700/60 bg-zinc-900/40 opacity-55 border-dashed',
    badge: 'bg-zinc-800 text-zinc-400 border-zinc-700',
    label: '已重写替代',
  },
  invalidated: {
    border: 'border-orange-500/50 bg-orange-950/20 border-dashed',
    badge: 'bg-orange-500/15 text-orange-300 border-orange-500/30',
    label: '失效闭包',
  },
  waiting_local_node: {
    border: 'border-sky-500/60 bg-sky-950/25',
    badge: 'bg-sky-500/15 text-sky-300 border-sky-500/30',
    label: '等待本地节点',
  },
  pending: {
    border: 'border-zinc-700/70 bg-zinc-900/80',
    badge: 'bg-zinc-800/80 text-zinc-400 border-zinc-700/80',
    label: '等待前置',
  },
  ready: {
    border: 'border-cyan-500/50 bg-cyan-950/20',
    badge: 'bg-cyan-500/15 text-cyan-300 border-cyan-500/30',
    label: '就绪',
  },
};

const EFFECT_STYLE: Record<string, string> = {
  read_only: 'text-zinc-400 bg-zinc-800/80',
  idempotent: 'text-sky-300 bg-sky-500/10',
  compensatable: 'text-indigo-300 bg-indigo-500/10',
  irreversible: 'text-amber-300 bg-amber-500/15 font-medium',
};

function DagNodeCard({ data }: NodeProps<Node<CustomNodeData>>) {
  const { dagNode, selected, onSelect } = data;
  const st = STATUS_STYLE[dagNode.status] ?? STATUS_STYLE.pending;

  const StatusIcon =
    dagNode.status === 'succeeded'
      ? CheckCircle2
      : dagNode.status === 'failed'
        ? XCircle
        : dagNode.status === 'blocked_approval'
          ? ShieldAlert
          : dagNode.status === 'superseded'
            ? GitBranch
            : dagNode.status === 'invalidated'
              ? RotateCcw
              : Clock;

  return (
    <div
      onClick={() => onSelect(dagNode)}
      className={`w-[252px] rounded-xl border p-3.5 transition-all cursor-pointer backdrop-blur-sm ${st.border} ${
        selected ? 'ring-2 ring-indigo-400/90 ring-offset-2 ring-offset-[#09090b]' : 'hover:border-zinc-500'
      }`}
    >
      <Handle type="target" position={Position.Left} className="!w-2.5 !h-2.5 !bg-zinc-500 !border-[#09090b]" />

      <div className="flex items-center justify-between gap-2 mb-2">
        <span className={`inline-flex items-center gap-1 text-[11px] px-2 py-0.5 rounded-full border ${st.badge}`}>
          <StatusIcon className="w-3 h-3" />
          {st.label}
        </span>
        <span className="font-mono text-[10px] text-zinc-500">
          r{dagNode.revision} · {dagNode.id.slice(0, 10)}
        </span>
      </div>

      <div className="text-[13px] font-medium text-zinc-100 leading-snug mb-1.5 line-clamp-2">
        {dagNode.title}
      </div>

      <div className="flex flex-wrap items-center gap-1.5 mt-2 pt-2 border-t border-white/[0.06]">
        {dagNode.toolName && (
          <span className="inline-flex items-center gap-1 font-mono text-[10px] px-1.5 py-0.5 rounded bg-white/[0.05] text-zinc-300">
            <Cpu className="w-2.5 h-2.5 text-indigo-400" />
            {dagNode.toolName}
          </span>
        )}
        <span className={`font-mono text-[10px] px-1.5 py-0.5 rounded ${EFFECT_STYLE[dagNode.effectClass] ?? EFFECT_STYLE.read_only}`}>
          {dagNode.effectClass}
        </span>
        {dagNode.checkpointId && (
          <span className="inline-flex items-center gap-0.5 font-mono text-[10px] px-1.5 py-0.5 rounded bg-emerald-500/10 text-emerald-300 ml-auto">
            <BookmarkCheck className="w-2.5 h-2.5" />
            CAS
          </span>
        )}
      </div>

      <Handle type="source" position={Position.Right} className="!w-2.5 !h-2.5 !bg-indigo-400 !border-[#09090b]" />
    </div>
  );
}

const nodeTypes = { dagCard: DagNodeCard };

function layoutDag(graph: DAGGraph): Record<string, { x: number; y: number }> {
  const ids = Object.keys(graph.nodes);
  const inDegree = new Map<string, number>();
  const outgoing = new Map<string, string[]>();
  for (const id of ids) {
    inDegree.set(id, 0);
    outgoing.set(id, []);
  }
  for (const e of graph.edges) {
    if (!graph.nodes[e.from] || !graph.nodes[e.to]) continue;
    outgoing.get(e.from)!.push(e.to);
    inDegree.set(e.to, (inDegree.get(e.to) ?? 0) + 1);
  }

  const layer = new Map<string, number>();
  const queue = ids.filter((id) => (inDegree.get(id) ?? 0) === 0);
  for (const id of queue) layer.set(id, 0);

  while (queue.length > 0) {
    const curr = queue.shift()!;
    const currL = layer.get(curr) ?? 0;
    for (const next of outgoing.get(curr) ?? []) {
      layer.set(next, Math.max(layer.get(next) ?? 0, currL + 1));
      inDegree.set(next, (inDegree.get(next) ?? 1) - 1);
      if ((inDegree.get(next) ?? 0) <= 0) queue.push(next);
    }
  }

  const columns = new Map<number, string[]>();
  for (const id of ids) {
    const col = layer.get(id) ?? 0;
    const list = columns.get(col) ?? [];
    list.push(id);
    columns.set(col, list);
  }

  const positions: Record<string, { x: number; y: number }> = {};
  for (const [col, list] of columns.entries()) {
    list.forEach((id, rowIdx) => {
      positions[id] = {
        x: 48 + col * 320,
        y: 60 + rowIdx * 165,
      };
    });
  }
  return positions;
}

export function DagCanvas({
  graph,
  selectedNodeId,
  onSelectNode,
}: {
  graph: DAGGraph;
  selectedNodeId: string | null;
  onSelectNode: (node: DAGNode) => void;
}) {
  const { nodes, edges } = useMemo(() => {
    const pos = layoutDag(graph);
    const rfNodes: Node<CustomNodeData>[] = Object.values(graph.nodes).map((n) => ({
      id: n.id,
      type: 'dagCard',
      position: pos[n.id] ?? { x: 40, y: 40 },
      data: {
        dagNode: n,
        selected: n.id === selectedNodeId,
        onSelect: onSelectNode,
      },
    }));

    const rfEdges: Edge[] = graph.edges.map((e, i) => {
      const targetNode = graph.nodes[e.to];
      const isSuperseded = graph.nodes[e.from]?.status === 'superseded';
      return {
        id: `e_${e.from}_${e.to}_${i}`,
        source: e.from,
        target: e.to,
        label: e.kind,
        animated: targetNode?.status === 'running' || targetNode?.status === 'blocked_approval',
        style: {
          stroke: isSuperseded
            ? '#52525b'
            : e.kind === 'verification'
              ? '#10b981'
              : e.kind === 'control'
                ? '#f59e0b'
                : '#6366f1',
          strokeWidth: isSuperseded ? 1.2 : 2,
          strokeDasharray: isSuperseded ? '5 4' : undefined,
        },
        labelStyle: { fill: '#a1a1aa', fontSize: 10, fontFamily: 'monospace' },
        labelBgStyle: { fill: '#18181b', fillOpacity: 0.9 },
        markerEnd: {
          type: MarkerType.ArrowClosed,
          color: isSuperseded ? '#52525b' : '#818cf8',
        },
      };
    });

    return { nodes: rfNodes, edges: rfEdges };
  }, [graph, selectedNodeId, onSelectNode]);

  return (
    <div className="w-full h-full min-h-[420px] rounded-xl overflow-hidden border border-white/[0.08] bg-[#0b0b0f]">
      <ReactFlow
        nodes={nodes}
        edges={edges}
        nodeTypes={nodeTypes}
        fitView
        fitViewOptions={{ padding: 0.2 }}
        proOptions={{ hideAttribution: true }}
      >
        <Background color="#27272a" gap={20} size={1} />
        <Controls />
      </ReactFlow>
    </div>
  );
}
