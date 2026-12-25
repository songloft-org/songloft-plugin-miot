import type { ConfigManager } from '../config/manager';
import type { DeviceTargetRef } from '../types';

export interface ReceiverTarget { key: string; account_id: string; device_id: string; name: string; group_id: string; members: DeviceTargetRef[]; available: boolean; error: string; }
const keyOf = (account: string, device: string) => JSON.stringify([account, device]);

export async function receiverTargets(configs: ConfigManager): Promise<ReceiverTarget[]> {
  const accounts = await configs.getAccounts();
  const groups = await configs.getDeviceGroups();
  const grouped = new Set(groups.filter(g => g.members.length >= 2).flatMap(g => g.members.map(m => keyOf(m.account_id, m.device_id))));
  const managed = new Set(accounts.flatMap(a => a.devices.filter(d => d.managed).map(d => keyOf(a.id, d.device_id))));
  const targets: ReceiverTarget[] = accounts.flatMap(a => a.devices.filter(d => d.managed && !grouped.has(keyOf(a.id, d.device_id)))
    .map(d => ({
      key: keyOf(a.id, d.device_id), account_id: a.id, device_id: d.device_id, name: d.device_name || d.device_id,
      group_id: '', members: [{ account_id: a.id, device_id: d.device_id }], available: true, error: ''
    })));
  for (const group of groups) {
    if (group.members.length < 2) continue;
    const available = group.members.every(m => managed.has(keyOf(m.account_id, m.device_id)));
    targets.push({
      key: JSON.stringify(['group', group.id, '']), ...group.members[0], name: group.name,
      group_id: group.id, available, error: available ? '' : '分组成员须全部存在且已启用管理', members: group.members.map(m => ({ account_id: m.account_id, device_id: m.device_id }))
    });
  }
  return targets;
}
