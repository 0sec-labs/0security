import type { StarlightRouteData } from '@astrojs/starlight/route-data';

export type SidebarEntry = StarlightRouteData['sidebar'][number];

export const hasCurrent = (entry: SidebarEntry): boolean =>
  entry.type === 'link' ? entry.isCurrent : entry.entries.some(hasCurrent);

export const isExternal = (href: string) => /^https?:\/\//.test(href);

export function sectionLabelFor(sidebar: SidebarEntry[]) {
  const section = sidebar.find(hasCurrent);
  if (section?.type === 'group' && section.label === 'Guides') {
    const topic = section.entries.find(hasCurrent);
    if (topic?.type === 'group') return topic.label;
  }
  return section?.label;
}
