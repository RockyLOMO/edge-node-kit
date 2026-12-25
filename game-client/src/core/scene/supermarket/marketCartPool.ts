/**
 * 星光超市 7 辆购物车守恒池（纯逻辑，零 DOM 依赖）。
 *
 * 守恒不变量：rackCount + returnCount + heldBy.size + sum(staffCarrying) === MARKET_TOTAL_CARTS (7)。
 * - 白天开店后店里通常已有 2 位在逛顾客占车，此时入口 cart_rack 仍整齐留有 5 辆；
 * - 顾客 / 玩家借出时 rackCount - 1、加入 heldBy；
 * - 归还到 cart_return 时从 heldBy 移除、returnCount + 1（若还在入口区也可直接放回 rackCount）；
 * - 员工（NPC 理货员 Sam 或公共规则下的员工）每次从 cart_return 只取 1 辆推回入口 cart_rack，一辆一辆平滑补齐。
 */
export const MARKET_TOTAL_CARTS = 7;
export const MARKET_CART_REPLENISH_LOW = 2;

export interface MarketCartPoolSnapshot {
  readonly total: number;
  readonly rackCount: number;
  readonly returnCount: number;
  readonly inUseCount: number;
  readonly staffCarryingCount: number;
}

export class MarketCartPool {
  readonly total: number;
  private rack = 0;
  private returned = 0;
  private readonly heldBy = new Map<string, number>();
  private nextLoanId = 0;
  private readonly staffCarrying = new Map<string, number>();

  constructor(total: number = MARKET_TOTAL_CARTS) {
    this.total = total;
    this.rack = total;
  }

  get rackCount(): number {
    return this.rack;
  }

  get returnCount(): number {
    return this.returned;
  }

  /** Identifies one continuous borrowing, even if the same actor returns and borrows again. */
  loanId(actorId: string): number | undefined {
    return this.heldBy.get(actorId);
  }

  hasHeld(actorId: string): boolean {
    return this.heldBy.has(actorId);
  }

  carryingCount(actorId: string): number {
    return this.staffCarrying.get(actorId) ?? 0;
  }

  totalStaffCarrying(): number {
    let sum = 0;
    for (const n of this.staffCarrying.values()) sum += n;
    return sum;
  }

  needsReplenish(): boolean {
    return this.returned > 0 && (this.rack <= MARKET_CART_REPLENISH_LOW || this.returned >= 2);
  }

  snapshot(): MarketCartPoolSnapshot {
    return {
      total: this.total,
      rackCount: this.rack,
      returnCount: this.returned,
      inUseCount: this.heldBy.size,
      staffCarryingCount: this.totalStaffCarrying(),
    };
  }

  borrowFromRack(actorId: string): boolean {
    if (this.heldBy.has(actorId)) return true;
    if (this.rack <= 0) return false;
    this.rack -= 1;
    this.heldBy.set(actorId, ++this.nextLoanId);
    return true;
  }

  depositToReturn(actorId: string): boolean {
    if (!this.heldBy.delete(actorId)) return false;
    this.returned += 1;
    return true;
  }

  returnDirectlyToRack(actorId: string): boolean {
    if (!this.heldBy.delete(actorId)) return false;
    this.rack += 1;
    return true;
  }

  /** 员工从回收区拿起 1 辆车：每次只拿一辆；已经推着一辆车时不能再拿，返回是否拿到。 */
  staffPickFromReturn(actorId: string): boolean {
    if (this.returned <= 0 || this.carryingCount(actorId) > 0) return false;
    this.returned -= 1;
    this.staffCarrying.set(actorId, this.carryingCount(actorId) + 1);
    return true;
  }

  /** 员工把手上推着的 1 辆车平滑推入入口车架后再提交入账：每次只入 1 辆，绝不一键蹦多辆。 */
  staffDepositOneToRack(actorId: string): boolean {
    const carried = this.carryingCount(actorId);
    if (carried <= 0) return false;
    if (carried === 1) this.staffCarrying.delete(actorId);
    else this.staffCarrying.set(actorId, carried - 1);
    this.rack += 1;
    return true;
  }

  /** 离场 / 异常释放：持有或搬运的购物车全部归位（优先回回收区，避免凭空消失） */
  releaseActorToReturn(actorId: string): void {
    if (this.heldBy.delete(actorId)) this.returned += 1;
    const carried = this.staffCarrying.get(actorId) ?? 0;
    if (carried > 0) {
      this.staffCarrying.delete(actorId);
      this.returned += carried;
    }
  }

  reset(): void {
    this.rack = this.total;
    this.returned = 0;
    this.heldBy.clear();
    this.staffCarrying.clear();
  }
}
