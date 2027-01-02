// src/components/nodes/DecisionNode.tsx
'use client';

import React, { memo, useState, useEffect } from 'react';
import { Handle, Position, NodeProps, useReactFlow } from 'reactflow';
import DeleteButton from '../DeleteButton';
import Picker from '../Picker';
import { DecisionNodeData, ConditionType } from '../../../services/flow/types/workflowTypes';
import { PickerOption } from '../../../services/flow/types/nodes';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';

const conditionOptions: PickerOption[] = [
  { id: ConditionType.EQUALS, label: 'Equals' },
  { id: ConditionType.THRESHOLD, label: 'Threshold' },
  { id: ConditionType.REGEX, label: 'Regex' },
];

const DecisionNode = memo(({ data, id }: NodeProps<DecisionNodeData>) => {
  const { t } = useTranslation('msp/workflows');
  const { getNode, setNodes } = useReactFlow();
  const node = getNode(id);
  const isSelected = node?.selected ?? false;

  const [nodeData, setNodeData] = useState<DecisionNodeData>({
    label: 'Decision',
    conditions: {},
    defaultOutput: { template: '', type: { value: '' } },
    outputs: [],
  });

  useEffect(() => {
    if (data && typeof data === 'object') {
      setNodeData(prevData => ({
        ...prevData,
        ...data,
      }));
    }
  }, [data]);

  const handleInputChange = (name: string, value: any) => {
    setNodeData(prev => ({ ...prev, [name]: value }));
    
    setNodes(nds =>
      nds.map(node => {
        if (node.id === id) {
          return {
            ...node,
            data: {
              ...node.data,
              [name]: value,
            },
          };
        }
        return node;
      })
    );
  };

  const handleConditionChange = (outputKey: string, field: 'type' | 'value', value: string) => {
    const updatedConditions = {
      ...nodeData.conditions,
      [outputKey]: {
        ...nodeData.conditions[outputKey],
        [field]: field === 'type' ? value as ConditionType : { template: value, type: { value: '' } },
      },
    };
    handleInputChange('conditions', updatedConditions);
  };

  const addCondition = () => {
    const newOutputKey = `output${Object.keys(nodeData.conditions).length + 1}`;
    const updatedConditions = {
      ...nodeData.conditions,
      [newOutputKey]: { 
        type: ConditionType.EQUALS,
        value: { template: '', type: { value: '' } }
      },
    };
    handleInputChange('conditions', updatedConditions);
  };

  return (
    <div className="px-tile-x py-list-row shadow-md rounded-md bg-[#2a2a3c] border-2 border-[#4a4a5e] text-white">
      {isSelected && <DeleteButton nodeId={id} />}
      <div className="flex justify-between items-center mb-head">
        <div className="rounded-full w-3 h-3 bg-[#00ffff]" />
        <div className="ml-toolbar">
          {/* i18n-literal: unused screen */}
          <div className="text-lg font-bold">Decision: {nodeData.label}</div>
        </div>
      </div>
      <Handle 
        type="target" 
        position={Position.Left} 
        className="w-3 h-3 !bg-[#00ffff]" 
        style={{ left: '-12px' }}
      />
      
      {Object.entries(nodeData.conditions).map(([outputKey, condition], index) => (
        <div key={outputKey} className="mt-head relative">
          {/* i18n-literal: unused screen */}
          <label className="block text-sm font-medium text-gray-300">Condition {index + 1}</label>
          <Picker
            label={t('flow.nodes.decision.type')}
            value={condition.type ?? ConditionType.EQUALS}
            options={conditionOptions}
            onChange={(value) => handleConditionChange(outputKey, 'type', value)}
          />
          <input
            type="text"
            value={condition.value?.template ?? ''}
            onChange={(e) => handleConditionChange(outputKey, 'value', e.target.value)}
            className="mt-help focus:ring-[#00ffff] focus:border-[#00ffff] block w-full shadow-sm sm:text-sm border-[#4a4a5e] rounded-md bg-[#3a3a4c] text-white"
            placeholder={t('flow.nodes.decision.conditionValue')}
            style={inputStyle}
          />
          <Handle
            type="source"
            position={Position.Right}
            id={outputKey}
            className="w-3 h-3 !bg-[#00ffff]"
            style={{ right: '-40px', top: '50%' }}
          />
        </div>
      ))}
      
      <button
        onClick={addCondition}
        className="mt-head px-tile-x py-list-row border border-transparent text-sm font-medium rounded-md text-[#2a2a3c] bg-[#00ffff] hover:bg-[#00cccc] focus:outline-none focus:ring-2 focus:ring-offset-2 focus:ring-[#00ffff]"
      >
        {/* i18n-literal: unused screen */}
        Add Condition
      </button>

      <div className="mt-head relative">
        <label className="block text-sm font-medium text-gray-300">{t('flow.nodes.decision.defaultOutput')}</label>
        <input
          type="text"
          value={nodeData.defaultOutput?.template ?? ''}
          onChange={(e) => handleInputChange('defaultOutput', { template: e.target.value, type: { value: '' } })}
          className="mt-label focus:ring-[#00ffff] focus:border-[#00ffff] block w-full shadow-sm sm:text-sm border-[#4a4a5e] rounded-md bg-[#3a3a4c] text-white"
          placeholder={t('flow.nodes.decision.defaultOutputProp')}
          style={inputStyle}
        />
        <Handle
          type="source"
          position={Position.Right}
          id="default"
          className="w-3 h-3 !bg-[#00ffff]"
          style={{ right: '-40px', top: '50%' }}
        />
      </div>
    </div>
  );
});

const inputStyle = {
  width: '100%',
  padding: '5px',
  background: '#3a3a4c',
  border: '1px solid #4a4a5e',
  borderRadius: '3px',
  color: '#ffffff',
};

DecisionNode.displayName = 'DecisionNode';

export default memo(DecisionNode);
