import type { Category } from '@prisma/client';
import { prisma } from '../../lib/prisma';

/** Small helper over the full category table (a few hundred rows at most). */
export class CategoryTree {
  byId = new Map<string, Category>();
  bySlug = new Map<string, Category>();
  children = new Map<string | null, Category[]>();

  constructor(rows: Category[]) {
    for (const c of rows) {
      this.byId.set(c.id, c);
      this.bySlug.set(c.slug, c);
      const list = this.children.get(c.parentId) ?? [];
      list.push(c);
      this.children.set(c.parentId, list);
    }
    for (const list of this.children.values()) list.sort((a, b) => a.sortOrder - b.sortOrder || a.name.localeCompare(b.name));
  }

  static async load() {
    return new CategoryTree(await prisma.category.findMany());
  }

  /** The category and all categories below it (any depth). */
  descendantIds(id: string, activeOnly = false): string[] {
    const out: string[] = [];
    const walk = (cid: string) => {
      const c = this.byId.get(cid);
      if (!c || (activeOnly && !c.active)) return;
      out.push(cid);
      for (const ch of this.children.get(cid) ?? []) walk(ch.id);
    };
    walk(id);
    return out;
  }

  /** Path from the root category down to this one. */
  path(id: string): Category[] {
    const out: Category[] = [];
    let c = this.byId.get(id);
    while (c) {
      out.unshift(c);
      c = c.parentId ? this.byId.get(c.parentId) : undefined;
    }
    return out;
  }

  root(id: string) {
    return this.path(id)[0];
  }

  /** True when the category and all its parents are active. */
  isVisible(id: string) {
    return this.path(id).every((c) => c.active);
  }
}
