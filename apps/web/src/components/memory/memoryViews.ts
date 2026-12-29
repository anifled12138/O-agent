export type KnowledgeView = 'preferences' | 'facts' | 'pitfalls' | 'wiki' | 'inbox' | 'archived';

export const splitTags = (value: string) => value.split(/[,，]/).map((x) => x.trim()).filter(Boolean);
