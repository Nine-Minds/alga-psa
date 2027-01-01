'use client';

/**
 * The pieces of a page that shows one record: a client, a contract, an asset. It stands on the page
 * as a list does, so its frame, heading row and actions are those of a list page: the record's name is
 * where a list has its heading. Tiles beside a side column go in a `BentoBoard`. The rules are in
 * docs/ui/design_guidelines.md ("Record pages").
 */
export {
  ListPage as RecordPage,
  ListPageHeading as RecordHeading,
  ListPageActions as PageActions,
  type ListPageAction as PageAction,
} from './ListToolbar';
