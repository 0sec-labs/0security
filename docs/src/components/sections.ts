import type { StarlightRouteData } from '@astrojs/starlight/route-data';

export type SidebarEntry = StarlightRouteData['sidebar'][number];

export const hasCurrent = (entry: SidebarEntry): boolean =>
  entry.type === 'link' ? entry.isCurrent : entry.entries.some(hasCurrent);

export const isExternal = (href: string) => /^https?:\/\//.test(href);

export const sectionLabelFor = (sidebar: SidebarEntry[]) => sidebar.find(hasCurrent)?.label;
