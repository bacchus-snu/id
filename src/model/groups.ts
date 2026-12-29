import { NoSuchEntryError } from './errors.js';
import Transaction from './transaction.js';
import type { Translation } from './translation.js';

interface GroupRow {
  idx: number;
  owner_group_idxs: Array<number>;
  name_ko: string;
  name_en: string;
  description_ko: string;
  description_en: string;
  identifier: string;
}

export interface Group {
  idx: number;
  ownerGroupIdxs: Array<number>;
  name: Translation;
  description: Translation;
  identifier: string;
}

export interface GroupService {
  identifier: string;
  name: Translation;
  url: string | null;
  color: string;
  underMaintenance: boolean;
}

interface GroupUserInfoRow {
  idx: number;
  name_ko: string;
  name_en: string;
  description_ko: string;
  description_en: string;
  identifier: string;
  display_order: number | null;
  is_pending: boolean;
  is_member: boolean;
  is_direct_member: boolean;
  is_owner: boolean;
  services: Array<GroupService>;
}

export interface GroupUserInfo {
  idx: number;
  name: Translation;
  description: Translation;
  identifier: string;
  displayOrder: number | null;
  isMember: boolean;
  isDirectMember: boolean;
  isPending: boolean;
  isOwner: boolean;
  services: Array<GroupService>;
}

interface GroupReachable {
  [groupIdx: number]: Array<number>;
}

interface GroupRelationshipRow {
  supergroup_idx: number;
  subgroup_idx: number;
}

export interface GroupRelationship {
  supergroupIdx: number;
  subgroupIdx: number;
}

const SELECT_GROUP = 'SELECT g.*, ARRAY(SELECT owner_group_idx FROM group_owners '
  + 'WHERE group_idx = g.idx ORDER BY owner_group_idx) AS owner_group_idxs FROM groups g ';

export default class Groups {
  constructor() {
  }

  public async create(
    tr: Transaction,
    name: Translation,
    description: Translation,
    identifier: string,
  ): Promise<number> {
    const query = 'INSERT INTO groups(name_ko, name_en, description_ko, '
      + 'description_en, identifier) VALUES ($1, $2, $3, $4, $5) RETURNING idx';
    const result = await tr.query<{ idx: number }>(query, [
      name.ko,
      name.en,
      description.ko,
      description.en,
      identifier,
    ]);
    await this.updateGroupReachableCache(tr);
    return result.rows[0].idx;
  }

  public async delete(tr: Transaction, groupIdx: number): Promise<number> {
    const query = 'DELETE FROM groups WHERE idx = $1 RETURNING idx';
    const result = await tr.query<{ idx: number }>(query, [groupIdx]);
    if (result.rows.length === 0) {
      throw new NoSuchEntryError();
    }
    await this.updateGroupReachableCache(tr);
    return result.rows[0].idx;
  }

  public async getGroupReachableArray(tr: Transaction, groupIdx: number): Promise<Array<number>> {
    const query = 'SELECT subgroup_idx FROM group_reachable_cache WHERE supergroup_idx = $1';
    const result = await tr.query<{ subgroup_idx: number }>(query, [groupIdx]);
    return result.rows.map(row => row.subgroup_idx);
  }

  public async getByIdx(tr: Transaction, idx: number): Promise<Group> {
    const query = SELECT_GROUP + 'WHERE g.idx = $1';
    const result = await tr.query<GroupRow>(query, [idx]);
    if (result.rows.length === 0) {
      throw new NoSuchEntryError();
    }
    return this.rowToGroup(result.rows[0]);
  }

  public async getByIdentifier(tr: Transaction, identifier: string): Promise<Group | null> {
    const query = SELECT_GROUP + 'WHERE g.identifier = $1';
    const result = await tr.query<GroupRow>(query, [identifier]);
    if (result.rows.length === 0) { return null; }
    return this.rowToGroup(result.rows[0]);
  }

  public async addOwnerGroup(
    tr: Transaction,
    groupIdx: number,
    ownerGroupIdx: number,
  ): Promise<void> {
    const query = 'INSERT INTO group_owners(group_idx, owner_group_idx) VALUES ($1, $2)';
    await tr.query(query, [groupIdx, ownerGroupIdx]);
  }

  public async removeOwnerGroup(
    tr: Transaction,
    groupIdx: number,
    ownerGroupIdx: number,
  ): Promise<void> {
    const query = 'DELETE FROM group_owners WHERE group_idx = $1 AND owner_group_idx = $2 '
      + 'RETURNING group_idx';
    const result = await tr.query(query, [groupIdx, ownerGroupIdx]);
    if (result.rows.length === 0) {
      throw new NoSuchEntryError();
    }
  }

  public async getUserGroupList(tr: Transaction, userIdx: number): Promise<Array<GroupUserInfo>> {
    const query = `
    WITH
      umem AS (SELECT user_idx, group_idx FROM user_memberships WHERE user_idx = $1),
      pend_umem AS (SELECT user_idx, group_idx FROM pending_user_memberships WHERE user_idx = $1)
    SELECT DISTINCT ON (g.display_order, g.idx)
      g.idx,
      g.name_ko,
      g.name_en,
      g.description_ko,
      g.description_en,
      g.identifier,
      g.display_order,
      (umem.user_idx IS NOT NULL) AS is_member,
      (dir.user_idx IS NOT NULL) AS is_direct_member,
      (pend_umem.user_idx IS NOT NULL) AS is_pending,
      (
        EXISTS (
          SELECT 1
          FROM group_owners o
          JOIN umem ON umem.group_idx = o.owner_group_idx
          WHERE o.group_idx = g.idx
        )
      ) AS is_owner,
      (
        SELECT COALESCE(
          json_agg(
            json_build_object(
              'identifier', s.identifier,
              'name', json_build_object('ko', s.name_ko, 'en', s.name_en),
              'url', s.url,
              'color', s.color,
              'underMaintenance', s.under_maintenance
            )
            ORDER BY s.display_order
          ),
          '[]'
        )
        FROM group_services gs
        JOIN services s ON s.idx = gs.service_idx
        WHERE gs.group_idx = g.idx
      ) AS services
    FROM umem
    RIGHT JOIN group_reachable_cache gr ON umem.group_idx = gr.supergroup_idx
    RIGHT JOIN groups g ON g.idx = gr.subgroup_idx
    LEFT JOIN umem dir ON dir.group_idx = g.idx
    LEFT JOIN pend_umem ON pend_umem.group_idx = g.idx
    WHERE EXISTS (SELECT 1 FROM group_owners o WHERE o.group_idx = g.idx)
    ORDER BY g.display_order NULLS LAST, g.idx, umem.user_idx
    `;
    const result = await tr.query<GroupUserInfoRow>(query, [userIdx]);
    return result.rows.map(row => this.rowToGroupUserInfo(row));
  }

  public async checkOwner(tr: Transaction, groupIdx: number, userIdx: number): Promise<boolean> {
    const query = 'SELECT EXISTS (SELECT 1 FROM user_memberships mem INNER JOIN group_owners o '
      + 'ON o.owner_group_idx = mem.group_idx WHERE mem.user_idx = $1 AND o.group_idx = $2)';
    const result = await tr.query<{ exists: boolean }>(query, [userIdx, groupIdx]);
    return result.rows[0].exists;
  }

  public async addGroupRelation(
    tr: Transaction,
    supergroupIdx: number,
    subgroupIdx: number,
  ): Promise<number> {
    const query = 'INSERT INTO group_relations(supergroup_idx, subgroup_idx) '
      + 'VALUES ($1, $2) RETURNING idx';
    const result = await tr.query<{ idx: number }>(query, [supergroupIdx, subgroupIdx]);
    await this.updateGroupReachableCache(tr);
    return result.rows[0].idx;
  }

  public async deleteGroupRelation(tr: Transaction, groupRelationIdx: number): Promise<number> {
    const query = 'DELETE FROM group_relations WHERE idx = $1 RETURNING idx';
    const result = await tr.query<{ idx: number }>(query, [groupRelationIdx]);
    if (result.rows.length === 0) {
      throw new NoSuchEntryError();
    }
    await this.updateGroupReachableCache(tr);
    return result.rows[0].idx;
  }

  public async updateGroupReachableCache(tr: Transaction): Promise<void> {
    let groupIdxArray: Array<number> = [];
    let groupRelationArray: Array<GroupRelationship> = [];
    const firstGroupReachable: GroupReachable = {};
    const cache: GroupReachable = {};

    tr.ensureHasAccessExclusiveLock('group_reachable_cache');
    // this will acquire ACCESS EXCLUSIVE lock for cache table
    await tr.query('TRUNCATE group_reachable_cache');

    // these queries should be executed AFTER acquiring lock
    groupIdxArray = await this.getAllIdx(tr);
    groupRelationArray = await this.getAllGroupRelation(tr);

    groupIdxArray.forEach(groupIdx => {
      firstGroupReachable[groupIdx] = [];
    });

    groupRelationArray.forEach(groupRelation => {
      const si = groupRelation.supergroupIdx;
      // maybe can use Set?
      if (!firstGroupReachable[si].includes(groupRelation.subgroupIdx)) {
        firstGroupReachable[si].push(groupRelation.subgroupIdx);
      }
    });

    groupIdxArray.forEach(gi => {
      this.dfsGroup(gi, cache, firstGroupReachable);
    });

    // build cache table
    for (const supergroupIdx of Object.keys(cache)) {
      for (const subgroupIdx of cache[Number(supergroupIdx)]) {
        const query =
          'INSERT INTO group_reachable_cache(supergroup_idx, subgroup_idx) VALUES ($1, $2)';
        await tr.query(query, [Number(supergroupIdx), Number(subgroupIdx)]);
      }
    }
  }

  private async getAllGroupRelation(tr: Transaction): Promise<Array<GroupRelationship>> {
    const query = 'SELECT supergroup_idx, subgroup_idx FROM group_relations';
    const result = await tr.query<GroupRelationshipRow>(query);
    return result.rows.map(row => this.rowToGroupRelation(row));
  }

  private dfsGroup(
    groupIdx: number,
    cache: GroupReachable,
    firstGroupReachable: GroupReachable,
  ): Array<number> {
    if (groupIdx in cache) {
      return cache[groupIdx];
    }

    const firstReachable: Array<number> = firstGroupReachable[groupIdx];
    let newReachable: Array<number> = [];

    firstReachable.forEach(gi => {
      newReachable = newReachable.concat(this.dfsGroup(gi, cache, firstGroupReachable));
    });

    const indexSet = new Set(newReachable.concat(firstReachable));
    indexSet.add(groupIdx);

    cache[groupIdx] = Array.from(indexSet);
    return cache[groupIdx];
  }

  private async getAllIdx(tr: Transaction): Promise<Array<number>> {
    const query = 'SELECT idx FROM groups';
    const result = await tr.query<{ idx: number }>(query);

    return result.rows.map(row => row.idx);
  }

  private rowToGroup(row: GroupRow): Group {
    return {
      idx: row.idx,
      ownerGroupIdxs: row.owner_group_idxs,
      name: {
        ko: row.name_ko,
        en: row.name_en,
      },
      description: {
        ko: row.description_ko,
        en: row.description_en,
      },
      identifier: row.identifier,
    };
  }

  private rowToGroupUserInfo(row: GroupUserInfoRow): GroupUserInfo {
    return {
      idx: row.idx,
      name: {
        ko: row.name_ko,
        en: row.name_en,
      },
      description: {
        ko: row.description_ko,
        en: row.description_en,
      },
      identifier: row.identifier,
      displayOrder: row.display_order,
      isPending: row.is_pending,
      isMember: row.is_member,
      isDirectMember: row.is_direct_member,
      isOwner: row.is_owner,
      services: row.services,
    };
  }

  private rowToGroupRelation(row: GroupRelationshipRow): GroupRelationship {
    return {
      supergroupIdx: row.supergroup_idx,
      subgroupIdx: row.subgroup_idx,
    };
  }
}
