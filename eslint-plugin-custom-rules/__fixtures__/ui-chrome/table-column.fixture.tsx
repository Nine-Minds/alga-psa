const SIZES = { width: '20%', minWidth: '120px' };

export const columns = (wide, share, minWidth) => [
  { title: 'No kind', dataIndex: 'a' },
  { title: 'Percent', dataIndex: 'b', kind: 'text', width: '20%' },
  { title: 'Percent and minimum', dataIndex: 'c', kind: 'text', width: '20%', minWidth: '120px' },
  { title: 'Percent by state', dataIndex: 'd', kind: 'text', width: wide ? '30%' : '20%' },
  { title: 'Percent from a value', dataIndex: 'e', kind: 'text', width: `${share}%` },
  { title: 'Fixed', dataIndex: 'f', kind: 'actions', width: '240px' },
  { title: 'Fixed and minimum', dataIndex: 'g', kind: 'actions', width: '15rem', minWidth: '210px' },
  { title: 'Minimum by state', dataIndex: 'h', kind: 'actions', minWidth: wide ? '430px' : '320px' },
  { title: 'Minimum from outside', dataIndex: 'i', kind: 'actions', minWidth },
  { title: 'Spread', dataIndex: 'j', ...SIZES },
  { title: 'All of it', dataIndex: ['k', 'l'], width: '20%', minWidth: '7rem' },
];
