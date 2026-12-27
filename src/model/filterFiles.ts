export const FILTER_KINDS = ['include', 'exclude', 'baseline'] as const;

export type FilterKind = (typeof FILTER_KINDS)[number];

export type FilterGroup = FilterKind | 'projectBaseline';

export type FilterPaths = Readonly<Record<FilterGroup, readonly string[]>>;

export interface FilterFileCommandTarget {
  filterKind?: FilterGroup;
  filterPath?: string;
}
