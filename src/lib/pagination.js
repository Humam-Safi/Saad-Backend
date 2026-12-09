import { z } from 'zod';

export const pageQuery = {
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
};

export function pageMeta(page, limit, total) {
  return { page, limit, total, total_pages: Math.max(1, Math.ceil(total / limit)) };
}

/** Builds parameterised SQL fragments: push(value) returns the next $n placeholder. */
export function sqlParams() {
  const values = [];
  const push = (v) => {
    values.push(v);
    return `$${values.length}`;
  };
  return { values, push };
}
