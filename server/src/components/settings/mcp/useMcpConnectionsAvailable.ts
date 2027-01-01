import { useProduct } from '@/context/ProductContext';

/**
 * People connect AI apps over MCP in the Enterprise PSA only. One condition for the connection lists and
 * for the name of the tabs that hold them, so the two always agree.
 */
export function useMcpConnectionsAvailable(): boolean {
  const { isPsa, edition } = useProduct();
  return isPsa && edition === 'enterprise';
}
