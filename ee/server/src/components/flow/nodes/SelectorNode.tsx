'use client';
import React, { memo, useCallback } from 'react';
import { Handle, Position, NodeProps, useReactFlow } from 'reactflow';
import DeleteButton from '../DeleteButton';
import { v4 as uuidv4 } from 'uuid';
import { SelectorNodeData, Input, Template } from '../../../services/flow/types/workflowTypes';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';

const SelectorNode = memo(({ data, id }: NodeProps<SelectorNodeData>) => {
  const { t } = useTranslation('msp/workflows');
  const { getNode, setNodes } = useReactFlow();
  const node = getNode(id);
  const isSelected = node?.selected ?? false;

  const addInput = useCallback(() => {
    const newInput: Input = {
      id: uuidv4(),
      label: `Input ${data.inputs.length + 1}`,
    };

    setNodes(nds =>
      nds.map(node => {
        if (node.id === id) {
          return {
            ...node,
            data: {
              ...node.data,
              inputs: [...data.inputs, newInput]
            }
          };
        }
        return node;
      })
    );
  }, [id, data.inputs, setNodes]);

  return (
    <div className="px-tile-x py-list-row shadow-md rounded-md bg-[#2a2a3c] border-2 border-[#4a4a5e] text-white">
      {isSelected && <DeleteButton nodeId={id} />}
      <div className="flex justify-between items-center mb-head">
        <div className="rounded-full w-3 h-3 bg-[#00ffff]" />
        <div className="ml-toolbar">
          {/* i18n-literal: unused screen */}
          <div className="text-lg font-bold">Selector: {data.label}</div>
        </div>
      </div>
      
      {data.inputs.map((input, index) => (
        <div key={input.id} className="mt-head relative">
          <Handle
            type="target"
            position={Position.Left}
            id={input.id}
            className="w-3 h-3 !bg-[#00ffff]"
            style={{ left: '-12px', top: '50%' }}
          />
          <label className="block text-sm font-medium text-gray-300">{input.label}</label>
        </div>
      ))}

      <button
        onClick={addInput}
        className="mt-head px-inset-x py-fact bg-[#00ffff] text-[#2a2a3c] rounded"
      >
        {/* i18n-literal: unused screen */}
        Add Input
      </button>

      <div className="mt-head relative">
        <label className="block text-sm font-medium text-gray-300">{t('flow.nodes.selector.defaultInput')}</label>
        <input
          type="text"
          value={data.defaultInput?.template || ''}
          onChange={(e) => {
            const newDefaultInput: Template = { template: e.target.value, type: { value: '' } };
            setNodes(nds =>
              nds.map(node => node.id === id ? { ...node, data: { ...node.data, defaultInput: newDefaultInput } } : node)
            );
          }}
          className="mt-label block w-full shadow-sm sm:text-sm border-[#4a4a5e] rounded-md bg-[#3a3a4c] text-white"
        />
      </div>

      <Handle
        type="source"
        position={Position.Right}
        id="output"
        className="w-3 h-3 !bg-[#00ffff]"
        style={{ right: '-12px', top: '50%' }}
      />
    </div>
  );
});

SelectorNode.displayName = 'SelectorNode';

export default SelectorNode;
