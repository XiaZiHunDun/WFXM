/**
 * Phase 15：能力安装记录与安装请求的持久化端口。
 *
 * 读写都按字符串时间戳传递，避免驱动差异；实现负责 Date <-> ISO 转换。
 */
import type {
  CapabilityInstallRequestRecord,
  CapabilityListFilter,
  CapabilityRecord,
  CapabilityRequestStatus,
} from "@butler/domain/capability.js"

export interface CapabilityStore {
  list(filter?: CapabilityListFilter): Promise<readonly CapabilityRecord[]>
  get(id: string): Promise<CapabilityRecord | null>
  upsert(record: CapabilityRecord): Promise<void>
  delete(id: string): Promise<void>
  createRequest(request: CapabilityInstallRequestRecord): Promise<void>
  getRequest(requestId: string): Promise<CapabilityInstallRequestRecord | null>
  listRequests(status?: CapabilityRequestStatus): Promise<readonly CapabilityInstallRequestRecord[]>
  decideRequest(input: {
    readonly requestId: string
    readonly status: "approved" | "rejected" | "expired"
    readonly decidedBy: string
    readonly reason?: string
    readonly now: Date
  }): Promise<void>
}
