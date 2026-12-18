/**
 * Categories repository (docs/specs/data-model.md §5.4 & §8, sync-protocol.md §11.3).
 * Enforces deterministic default category IDs, `is_unmodified_seed`, max depth 2,
 * ledger isolation, and immutability of `kind` once referenced.
 */
import { deterministicCategoryId, type Uuid } from '@/core/ids';
import type { CategoryKind, CategoryRef } from '@/domain/transactions';
import { ForeignKeyViolationError } from '@/data/db/errors';
import { tickPersistedHlc, type RepositoryContext } from '@/data/repositories/context';
import { OutboxRepository } from '@/data/repositories/outboxRepository';

export interface CategoryRecord {
  readonly id: Uuid;
  readonly ledgerId: Uuid;
  readonly name: string;
  readonly kind: CategoryKind;
  readonly parentId: Uuid | null;
  readonly icon: string | null;
  readonly color: string | null;
  readonly slug: string | null;
  readonly isSystem: boolean;
  readonly isUnmodifiedSeed: boolean;
  readonly sortKey: string;
  readonly archivedAt: number | null;
  readonly deletedAt: number | null;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly version: number;
}

export interface CreateCategoryInput {
  readonly id?: Uuid;
  readonly ledgerId: Uuid;
  readonly name: string;
  readonly kind: CategoryKind;
  readonly parentId?: Uuid | null;
  readonly icon?: string | null;
  readonly color?: string | null;
  readonly slug?: string | null;
  readonly isSystem?: boolean;
  readonly sortKey?: string;
}

export interface DefaultCategorySeed {
  readonly slug: string;
  readonly name: string;
  readonly kind: CategoryKind;
  readonly color: string;
  readonly icon: string;
}

export const DEFAULT_CATEGORY_SEEDS: readonly DefaultCategorySeed[] = [
  {
    slug: 'income.salary',
    name: 'Salary',
    kind: 'income',
    color: 'chart.emerald',
    icon: 'briefcase',
  },
  {
    slug: 'income.freelance',
    name: 'Freelance',
    kind: 'income',
    color: 'chart.teal',
    icon: 'laptop',
  },
  {
    slug: 'income.other',
    name: 'Other income',
    kind: 'income',
    color: 'chart.other',
    icon: 'plus-circle',
  },
  {
    slug: 'expense.groceries',
    name: 'Groceries',
    kind: 'expense',
    color: 'chart.amber',
    icon: 'shopping-cart',
  },
  {
    slug: 'expense.dining',
    name: 'Dining',
    kind: 'expense',
    color: 'chart.rose',
    icon: 'utensils',
  },
  {
    slug: 'expense.transport',
    name: 'Transport',
    kind: 'expense',
    color: 'chart.teal',
    icon: 'car',
  },
  {
    slug: 'expense.utilities',
    name: 'Bills & utilities',
    kind: 'expense',
    color: 'chart.azure',
    icon: 'zap',
  },
  { slug: 'expense.housing', name: 'Housing', kind: 'expense', color: 'chart.azure', icon: 'home' },
  { slug: 'expense.health', name: 'Health', kind: 'expense', color: 'chart.rose', icon: 'heart' },
  {
    slug: 'expense.shopping',
    name: 'Shopping',
    kind: 'expense',
    color: 'chart.orchid',
    icon: 'shopping-bag',
  },
  {
    slug: 'expense.education',
    name: 'Education',
    kind: 'expense',
    color: 'chart.iris',
    icon: 'book-open',
  },
  {
    slug: 'expense.other',
    name: 'Other expense',
    kind: 'expense',
    color: 'chart.other',
    icon: 'circle',
  },
];

interface RawCategoryRow extends Record<string, unknown> {
  id: string;
  ledger_id: string;
  name: string;
  kind: string;
  parent_id: string | null;
  icon: string | null;
  color: string | null;
  slug: string | null;
  is_system: number;
  is_unmodified_seed: number;
  sort_key: string;
  archived_at: number | null;
  deleted_at: number | null;
  created_at: number;
  updated_at: number;
  version: number;
}

function mapCategoryRow(row: RawCategoryRow): CategoryRecord {
  return Object.freeze({
    id: row.id as Uuid,
    ledgerId: row.ledger_id as Uuid,
    name: row.name,
    kind: row.kind as CategoryKind,
    parentId: row.parent_id as Uuid | null,
    icon: row.icon,
    color: row.color,
    slug: row.slug,
    isSystem: row.is_system === 1,
    isUnmodifiedSeed: row.is_unmodified_seed === 1,
    sortKey: row.sort_key,
    archivedAt: row.archived_at,
    deletedAt: row.deleted_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    version: row.version,
  });
}

function serializeCategoryPayload(cat: CategoryRecord, deviceId: Uuid): Record<string, unknown> {
  return {
    id: cat.id,
    ledger_id: cat.ledgerId,
    name: cat.name,
    kind: cat.kind,
    parent_id: cat.parentId,
    icon: cat.icon,
    color: cat.color,
    slug: cat.slug,
    is_system: cat.isSystem,
    sort_key: cat.sortKey,
    archived_at: cat.archivedAt === null ? null : new Date(cat.archivedAt).toISOString(),
    deleted_at: cat.deletedAt === null ? null : new Date(cat.deletedAt).toISOString(),
    created_at: new Date(cat.createdAt).toISOString(),
    updated_at: new Date(cat.updatedAt).toISOString(),
    origin_device_id: deviceId,
  };
}

export class CategoryRepository {
  private readonly ctx: RepositoryContext;
  private readonly outbox: OutboxRepository;

  constructor(ctx: RepositoryContext, outbox?: OutboxRepository) {
    this.ctx = ctx;
    this.outbox = outbox ?? new OutboxRepository(ctx);
  }

  getById(ledgerId: Uuid, categoryId: Uuid): CategoryRecord | null {
    const row = this.ctx.driver.getFirst<RawCategoryRow>(
      'SELECT * FROM categories WHERE ledger_id = ? AND id = ? AND deleted_at IS NULL;',
      [ledgerId, categoryId],
    );
    return row ? mapCategoryRow(row) : null;
  }

  listByLedger(ledgerId: Uuid, options?: { readonly includeArchived?: boolean }): CategoryRecord[] {
    const includeArchived = options?.includeArchived ?? false;
    const sql = includeArchived
      ? 'SELECT * FROM categories WHERE ledger_id = ? AND deleted_at IS NULL ORDER BY sort_key ASC, name ASC;'
      : 'SELECT * FROM categories WHERE ledger_id = ? AND deleted_at IS NULL AND archived_at IS NULL ORDER BY sort_key ASC, name ASC;';
    return this.ctx.driver.getAll<RawCategoryRow>(sql, [ledgerId]).map(mapCategoryRow);
  }

  listCategoryRefs(ledgerId: Uuid): ReadonlyMap<Uuid, CategoryRef> {
    const cats = this.listByLedger(ledgerId, { includeArchived: true });
    const map = new Map<Uuid, CategoryRef>();
    for (const c of cats) {
      map.set(
        c.id,
        Object.freeze({
          id: c.id,
          ledgerId: c.ledgerId,
          kind: c.kind,
        }),
      );
    }
    return map;
  }

  // Merge only untouched local defaults into their matching seeded category.
  mergeLocalSeedDuplicates(ledgerId: Uuid): void {
    this.ctx.driver.withImmediateTransaction(() => {
      const pairs = this.ctx.driver.getAll<{ old_id: string; new_id: string }>(
        `SELECT a.id AS old_id, min(b.id) AS new_id FROM categories a JOIN categories b
           ON b.ledger_id = a.ledger_id AND b.kind = a.kind
           AND lower(trim(b.name)) = lower(trim(a.name)) AND b.parent_id IS a.parent_id
         WHERE a.ledger_id = ? AND a.id <> b.id AND a.version = 0
           AND a.is_system = 1 AND a.is_unmodified_seed = 1 AND a.slug IS NULL
           AND a.deleted_at IS NULL AND a.archived_at IS NULL
           AND b.is_system = 1 AND b.slug IS NOT NULL
           AND b.deleted_at IS NULL AND b.archived_at IS NULL
         AND NOT EXISTS (SELECT 1 FROM sync_outbox o WHERE o.entity = 'category' AND o.entity_id = a.id AND o.status = 'in_flight')
         GROUP BY a.id HAVING count(*) = 1`,
        [ledgerId],
      );
      const driver = this.ctx.driver;
      for (const { old_id: oldId, new_id: newId } of pairs) {
        // Do not collapse two separate allocations in the same budget.
        const budgetConflict = driver.getFirst(
          `SELECT 1 FROM budget_items a JOIN budget_items b ON a.budget_id = b.budget_id
           WHERE a.category_id = ? AND b.category_id = ? LIMIT 1;`,
          [oldId, newId],
        );
        if (budgetConflict) continue;
        driver.run('UPDATE transaction_lines SET category_id = ? WHERE category_id = ?;', [
          newId,
          oldId,
        ]);
        driver.run('UPDATE budget_items SET category_id = ? WHERE category_id = ?;', [
          newId,
          oldId,
        ]);
        driver.run('UPDATE merchants SET default_category_id = ? WHERE default_category_id = ?;', [
          newId,
          oldId,
        ]);
        driver.run('UPDATE categories SET parent_id = ? WHERE parent_id = ?;', [newId, oldId]);
        const outbox = driver.getAll<{
          seq: number;
          entity: string;
          entity_id: string;
          data: string;
        }>(
          "SELECT seq, entity, entity_id, data FROM sync_outbox WHERE scope_id = ? AND status <> 'in_flight';",
          [ledgerId],
        );
        for (const entry of outbox) {
          if (entry.entity === 'category' && entry.entity_id === oldId) {
            driver.run('DELETE FROM sync_outbox WHERE seq = ?;', [entry.seq]);
            continue;
          }
          try {
            const data = JSON.parse(entry.data) as Record<string, unknown>;
            let changed = false;
            for (const key of ['category_id', 'default_category_id', 'parent_id']) {
              if (data[key] === oldId) {
                data[key] = newId;
                changed = true;
              }
            }
            if (Array.isArray(data.lines)) {
              for (const line of data.lines as Record<string, unknown>[]) {
                if (line.category_id === oldId) {
                  line.category_id = newId;
                  changed = true;
                }
              }
            }
            if (changed)
              driver.run('UPDATE sync_outbox SET data = ? WHERE seq = ?;', [
                JSON.stringify(data),
                entry.seq,
              ]);
          } catch {
            // Leave malformed outbox entries for the existing sync error handling.
          }
        }
        driver.run('DELETE FROM categories WHERE id = ?;', [oldId]);
      }
    });
  }

  seedDefaults(ledgerId: Uuid): CategoryRecord[] {
    return this.ctx.driver.withImmediateTransaction(() => {
      const seeded: CategoryRecord[] = [];
      for (let i = 0; i < DEFAULT_CATEGORY_SEEDS.length; i += 1) {
        const seed = DEFAULT_CATEGORY_SEEDS[i]!;
        const id = deterministicCategoryId(ledgerId, seed.slug);
        const existingRow = this.ctx.driver.getFirst<RawCategoryRow>(
          `SELECT * FROM categories WHERE ledger_id = ? AND
           (id = ? OR slug = ? OR (is_system = 1 AND kind = ? AND parent_id IS NULL
             AND lower(trim(name)) = lower(trim(?)) AND deleted_at IS NULL));`,
          [ledgerId, id, seed.slug, seed.kind, seed.name],
        );
        if (existingRow) {
          if (existingRow.deleted_at === null) {
            seeded.push(mapCategoryRow(existingRow));
          }
          continue;
        }

        const now = this.ctx.nowMs();
        const hlc = tickPersistedHlc(this.ctx);
        const mutationId = this.ctx.nextUuid();
        const sortKey = `a${String(i).padStart(2, '0')}`;

        this.ctx.driver.run(
          `INSERT INTO categories (
             id, ledger_id, name, kind, parent_id, icon, color, slug,
             is_system, is_unmodified_seed, sort_key, archived_at, deleted_at,
             created_at, updated_at, version, field_clock, last_mutation_id, origin_device_id
           ) VALUES (?, ?, ?, ?, NULL, ?, ?, ?, 1, 1, ?, NULL, NULL, ?, ?, 0, '{}', ?, ?);`,
          [
            id,
            ledgerId,
            seed.name,
            seed.kind,
            seed.icon,
            seed.color,
            seed.slug,
            sortKey,
            now,
            now,
            mutationId,
            this.ctx.deviceId,
          ],
        );

        const created = this.getById(ledgerId, id)!;
        this.outbox.enqueue({
          mutationId,
          scopeType: 'ledger',
          scopeId: ledgerId,
          entity: 'category',
          entityId: id,
          op: 'upsert',
          baseVersion: null,
          hlc,
          changedFields: ['name', 'kind', 'icon', 'color', 'slug', 'is_system', 'sort_key'],
          payload: serializeCategoryPayload(created, this.ctx.deviceId),
        });
        seeded.push(created);
      }
      return seeded;
    });
  }

  create(input: CreateCategoryInput): CategoryRecord {
    const name = input.name.trim();
    if (name.length < 1 || name.length > 40) {
      throw new RangeError('Category name must be 1–40 characters.');
    }

    return this.ctx.driver.withImmediateTransaction(() => {
      const duplicate = this.ctx.driver.getFirst(
        `SELECT 1 FROM categories WHERE ledger_id = ? AND kind = ? AND parent_id IS ?
         AND lower(trim(name)) = lower(trim(?)) AND deleted_at IS NULL AND archived_at IS NULL LIMIT 1;`,
        [input.ledgerId, input.kind, input.parentId ?? null, name],
      );
      if (duplicate) throw new Error('A category with this name already exists.');
      if (input.parentId) {
        const parent = this.getById(input.ledgerId, input.parentId);
        if (!parent) {
          throw new ForeignKeyViolationError(
            `Parent category ${input.parentId} not found in ledger ${input.ledgerId}.`,
          );
        }
        if (parent.parentId !== null) {
          throw new Error('Categories support a maximum hierarchy depth of 2.');
        }
        if (parent.kind !== input.kind) {
          throw new Error(
            `Child category kind "${input.kind}" must match parent kind "${parent.kind}".`,
          );
        }
      }

      const id =
        input.id ??
        (input.slug ? deterministicCategoryId(input.ledgerId, input.slug) : this.ctx.nextUuid());
      const now = this.ctx.nowMs();
      const hlc = tickPersistedHlc(this.ctx);
      const mutationId = this.ctx.nextUuid();

      this.ctx.driver.run(
        `INSERT INTO categories (
           id, ledger_id, name, kind, parent_id, icon, color, slug,
           is_system, is_unmodified_seed, sort_key, archived_at, deleted_at,
           created_at, updated_at, version, field_clock, last_mutation_id, origin_device_id
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, NULL, NULL, ?, ?, 0, '{}', ?, ?);`,
        [
          id,
          input.ledgerId,
          name,
          input.kind,
          input.parentId ?? null,
          input.icon ?? null,
          input.color ?? null,
          input.slug ?? null,
          input.isSystem ? 1 : 0,
          input.sortKey ?? 'b0',
          now,
          now,
          mutationId,
          this.ctx.deviceId,
        ],
      );

      const created = this.getById(input.ledgerId, id)!;
      this.outbox.enqueue({
        mutationId,
        scopeType: 'ledger',
        scopeId: input.ledgerId,
        entity: 'category',
        entityId: id,
        op: 'upsert',
        baseVersion: null,
        hlc,
        changedFields: [
          'name',
          'kind',
          'parent_id',
          'icon',
          'color',
          'slug',
          'is_system',
          'sort_key',
        ],
        payload: serializeCategoryPayload(created, this.ctx.deviceId),
      });

      return created;
    });
  }

  update(
    ledgerId: Uuid,
    categoryId: Uuid,
    patch: {
      readonly name?: string;
      readonly icon?: string | null;
      readonly color?: string | null;
      readonly archivedAt?: number | null;
    },
  ): CategoryRecord {
    return this.ctx.driver.withImmediateTransaction(() => {
      const existing = this.getById(ledgerId, categoryId);
      if (!existing) {
        throw new Error(`Category ${categoryId} not found in ledger ${ledgerId}.`);
      }

      const nextName = patch.name !== undefined ? patch.name.trim() : existing.name;
      if (nextName.length < 1 || nextName.length > 40) {
        throw new RangeError('Category name must be 1–40 characters.');
      }

      const nextArchivedAt =
        patch.archivedAt === undefined ? existing.archivedAt : patch.archivedAt;
      if (nextArchivedAt === null) {
        const duplicate = this.ctx.driver.getFirst(
          `SELECT 1 FROM categories WHERE ledger_id = ? AND kind = ? AND parent_id IS ?
           AND lower(trim(name)) = lower(trim(?)) AND id <> ?
           AND deleted_at IS NULL AND archived_at IS NULL LIMIT 1;`,
          [ledgerId, existing.kind, existing.parentId, nextName, categoryId],
        );
        if (duplicate) throw new Error('A category with this name already exists.');
      }

      const changedFields: string[] = [];
      if (patch.name !== undefined) changedFields.push('name');
      if (patch.icon !== undefined) changedFields.push('icon');
      if (patch.color !== undefined) changedFields.push('color');
      if (patch.archivedAt !== undefined) changedFields.push('archived_at');
      if (changedFields.length === 0) {
        return existing;
      }

      const now = this.ctx.nowMs();
      const hlc = tickPersistedHlc(this.ctx);
      const mutationId = this.ctx.nextUuid();

      this.ctx.driver.run(
        `UPDATE categories
         SET name = ?, icon = ?, color = ?, archived_at = ?, is_unmodified_seed = 0,
             updated_at = ?, last_mutation_id = ?, origin_device_id = ?
         WHERE ledger_id = ? AND id = ?;`,
        [
          nextName,
          patch.icon !== undefined ? patch.icon : existing.icon,
          patch.color !== undefined ? patch.color : existing.color,
          patch.archivedAt !== undefined ? patch.archivedAt : existing.archivedAt,
          now,
          mutationId,
          this.ctx.deviceId,
          ledgerId,
          categoryId,
        ],
      );

      const updated = this.getById(ledgerId, categoryId)!;
      this.outbox.enqueue({
        mutationId,
        scopeType: 'ledger',
        scopeId: ledgerId,
        entity: 'category',
        entityId: categoryId,
        op: 'upsert',
        baseVersion: existing.version > 0 ? existing.version : null,
        hlc,
        changedFields,
        payload: serializeCategoryPayload(updated, this.ctx.deviceId),
      });

      return updated;
    });
  }

  /**
   * Soft-deletes a category ONLY if no transaction lines, active child categories,
   * or merchant defaults reference it (docs/specs/data-model.md §5.4).
   */
  softDelete(ledgerId: Uuid, categoryId: Uuid): void {
    this.ctx.driver.withImmediateTransaction(() => {
      const existing = this.getById(ledgerId, categoryId);
      if (!existing) {
        return;
      }

      const lineRefs = this.ctx.driver.getFirst<{ cnt: number }>(
        'SELECT count(*) AS cnt FROM transaction_lines WHERE category_id = ?;',
        [categoryId],
      );
      if ((lineRefs?.cnt ?? 0) > 0) {
        throw new ForeignKeyViolationError(
          `Cannot delete category ${categoryId} because transaction lines reference it. Archive the category instead.`,
        );
      }

      const childRefs = this.ctx.driver.getFirst<{ cnt: number }>(
        'SELECT count(*) AS cnt FROM categories WHERE ledger_id = ? AND parent_id = ? AND deleted_at IS NULL;',
        [ledgerId, categoryId],
      );
      if ((childRefs?.cnt ?? 0) > 0) {
        throw new ForeignKeyViolationError(
          `Cannot delete category ${categoryId} because active subcategories reference it.`,
        );
      }

      const merchantRefs = this.ctx.driver.getFirst<{ cnt: number }>(
        'SELECT count(*) AS cnt FROM merchants WHERE ledger_id = ? AND default_category_id = ?;',
        [ledgerId, categoryId],
      );
      if ((merchantRefs?.cnt ?? 0) > 0) {
        throw new ForeignKeyViolationError(
          `Cannot delete category ${categoryId} because merchants reference it as default.`,
        );
      }

      const now = this.ctx.nowMs();
      const hlc = tickPersistedHlc(this.ctx);
      const mutationId = this.ctx.nextUuid();

      this.ctx.driver.run(
        `UPDATE categories
         SET deleted_at = ?, is_unmodified_seed = 0, updated_at = ?, last_mutation_id = ?, origin_device_id = ?
         WHERE ledger_id = ? AND id = ?;`,
        [now, now, mutationId, this.ctx.deviceId, ledgerId, categoryId],
      );

      const deletedRow: CategoryRecord = {
        ...existing,
        isUnmodifiedSeed: false,
        deletedAt: now,
        updatedAt: now,
      };
      this.outbox.enqueue({
        mutationId,
        scopeType: 'ledger',
        scopeId: ledgerId,
        entity: 'category',
        entityId: categoryId,
        op: 'delete',
        baseVersion: existing.version > 0 ? existing.version : null,
        hlc,
        changedFields: ['deleted_at'],
        payload: serializeCategoryPayload(deletedRow, this.ctx.deviceId),
      });
    });
  }
}
