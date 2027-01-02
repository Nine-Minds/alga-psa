import React from 'react';
import { cn } from '../lib/utils';
import '../styles/card-columns.css';

/**
 * Cards of different heights in 1 to 4 columns by window width, one `block` apart, without
 * holes under the short ones. Give it the cards in list order, one child per card: the first
 * row reads across, and Tab follows the list. The layout is CSS alone, so the server and the
 * browser render the same. `wide` is for cards that hold a chart or rows of their own: never
 * more than 2 columns.
 */
export function CardColumns({ children, className, id, wide }: { children: React.ReactNode; className?: string; id?: string; wide?: boolean }) {
  return (
    <div id={id} className={cn('card-columns', wide && 'card-columns-wide', className)}>
      <div>{children}</div>
    </div>
  );
}
