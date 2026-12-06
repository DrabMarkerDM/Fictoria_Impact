/*
 * mount_follow.js — 骑乘：解除骑乘 + 跟随模式下的载具驱动与朝向。
 *
 * 🔴 2026-11-27：本模块原来的「自动上马」（`tryMount`）已**整条删除**。它就是
 * `ride @s start_riding @e[type=<16 格内最近一只生物载具>,c=1,r=4]` —— 在 16 格范围里
 * 随便挑一匹空着的马 / 驴 / 猪，不看是谁的、不看有没有主人正骑着、不看玩家在不在场。
 * 表现就是「跟随 + 骑乘模式下，玩家一骑马，她立刻骑上附近的另一匹马」；tag 一旦抖动
 * （mount_on/off 的 queue_command 互相覆盖）就变成「上马↔下马」高频鬼畜。
 * 上马现在**只保留玩家侧动作**：`/ride` 命令、手持有鞍交互。她不会再自己挑坐骑。
 * JSON 的 `behavior.find_mount` 此前已删除（引擎行为，不看模式、不用走路）。
 *
 * 🔴 2026-11-27 第二次定论（删掉 tryMount 后仍复现）：把她放上马背的是**「下马」这个动作本身**。
 * `scan()` 的未授权分支与 `watchUnauthorizedRide` 每 20 tick 对「没开骑乘模式却坐在载具上」的她
 * 发 `ride @s stop_riding` + `triggerEvent("mount_off")`（`mount_off` 的 queue_command 里又有一条
 * `ride @s stop_riding`），两条相差约 1 tick。只要这个动作存在，她就会立刻被放回附近的马背
 * （玩家骑马时她正跟着，马就在 4 格内），于是变成高频「上马↔下马」。
 * 把两条链**整块停掉**后用户实测「压根不骑了」，恢复即复现 ⇒ 已永久删除。
 * 本模块的「未授权自动下马」永久不存在；下马只剩玩家主动点 UI 的
 * `dismountNow`（她确实骑着时才发正常的 stop_riding）。
 *
 * 🔴 2026-12-05 `trySeat`：mode 开 + 座位为空 + 非战斗 → 坐上 4 格内最近的可坐实体（含坐垫）。
 * 不是上面那个 bug 的复活 —— 未授权下马链仍永久删除，这里只单向「坐上」。
 * 🔴 静态座（无 `health`）**只坐不推、不脱困传送**：applyImpulse 推不动家具，
 *    checkVehicleRescue 会把人家的坐垫搬到你脚边。
 * JSON 的 `find_mount(within_radius 16)` 保留 —— 它负责走过去骑远处坐骑，本函数只管紧邻的。
 * 战斗走位归引擎（mount_pathing + 攻击行为），近战 /
 * 远程 / 冲刺的冲量由 main.js 打在她本人身上，不再推载具；只有「跟随玩家」模式才推载具，走本
 * 模块的独立通道（直接 applyImpulse）。船 / 竹筏 / 带箱子的船不在本模块 —— 见
 * `common/travel/vehicle_follow.js`，脱困传送（太远 / 卡住 + 前方有坎）两边共用它的实现。
 * 跟随不交给 main.js 的原因：群骑纷争之后引擎对载具的物理处理变了（驯服马无鞍一步不动、带鞍
 * 一顿一顿），载具跟随的冲量若再走「她 → entityRidingOn」那条共用通道会和载具物理打架。
 * 三个修正（都源自「冲量只能推、不能转」）：
 * ① 朝向：applyImpulse 不改变 rotation，载具的 AI 会乱转 →「马身朝后、被推着倒着走」。驱动时
 * 把载具朝向强行对准玩家，女仆也用 setRotation 对齐（她不能 teleport，那会断骑乘）。
 * ⚠️ 转朝向的 teleport 必须带 keepVelocity，否则每转一次就把速度清零一次。
 * ② 速度：SAPI 没有写 `minecraft:movement` 的接口，能给载具加移速的只有 `speed` 效果，远距离
 * 补一层（近距离不补，避免贴脸冲刺）。
 * ③ 载具泛化：不再 `type=horse`，而是任意带 `minecraft:rideable` 的生物载具；船 / 矿车 /
 * 运输船排除（不吃冲量也不吃 speed）。
 * 门控：跟随才推 —— UI 的 `fictoria_ui:mode === 0`，或 UI 没写过时背包里有她的指令物品
 * （dm34 系 maid_command，其余 follow_command，判据在 follow_recall.isFollowing）。随机 / 巡逻一律松手。
 */
import { system, world } from "@minecraft/server";
import { isInCombat, factionOf } from "../core/camp_faction.js";
import { isPlayerMounted } from "./ride_guard.js";
import { checkVehicleRescue } from "./vehicle_follow.js";
import { refreshMaids, getMaids, isFollowing } from "./follow_recall.js";

const RIDE_TAG = "maid:mount_ride";

/*
 * 🔴 2026-11-27 实测定论：**「下马」这个动作本身就是「上马」的来源**。
 * 把 scan 的未授权分支 + watchUnauthorizedRide 全部停掉（整个模块不再发任何
 * `ride @s stop_riding` / `mount_off`）之后，用户实测「压根不骑了」；恢复就复现。
 * ⇒ 整条「未授权自动下马」链已**永久删除**，本模块不再对骑乘状态做任何纠正。
 * 上马只剩玩家侧动作（`/ride`、手持有鞍交互）；关掉 UI 的骑乘仍走 dismountNow（用户主动点）。
 */

/*
 * 骑乘模式的**唯一真值源 = `maid:mount_ride` tag**。
 * ⚠️ 曾经的 `fictoria_ui:mount_mode` 动态属性已废弃：它一旦被写成 1 就永久留着，
 * 而 tag 会因为 mount_on / mount_off 里的 `queue_command` 丢失 —— 两者对不上时就出现
 * 「UI 显示未开启（读 tag）、JS 却照样把 ride 发出去（读 DP）」。
 * 现在两个方向都由 SAPI 直接读写 tag：同步、必落地、只有一个真值源，显示与行为不可能再分叉。
 * 老存档里残留的 `fictoria_ui:mount_mode` 值不再被任何代码读取，随它去。
 */
export function isMountModeOn(unit) {
    try {
        return !!unit.hasTag(RIDE_TAG);
    } catch (_) {
        return false;
    }
}

/** 写开关：直接改 tag（同步、必落地）。组件组的挂/摘仍由 mount_on / mount_off 负责。 */
export function setMountMode(unit, on) {
    try {
        if (on) unit.addTag(RIDE_TAG);
        else unit.removeTag(RIDE_TAG);
    } catch (_) { }
}

/**
 * 冲量尺度：与 main.js 的 `CORE_SCALE = 0.028 * 34` 对齐。
 * 这边直接把速度乘成冲量打给载具，不经过 main.js 的 ActiveMovers。
 */
const IMPULSE_SCALE = 0.028 * 34;

/** 每 tick 最大速度变化（平滑，避免第一拍就把载具抽出去）。 */
const MAX_ACCEL = 0.02;

const CONFIG = {
    scanIntervalTicks: 20,
    seatSearchRadius: 4,       // 直接落座半径；16 格走过去骑仍归 JSON find_mount
    seatSeekRetryTicks: 20,    // 落座重试间隔；找不到座位也计冷却，否则退化成每 tick 扫描
    // 下马重试：每 4 tick 发一次，最多 12 次（约 2.4 秒）
    dismountRetryTicks: 4,
    dismountAttempts: 12,
    // 跟随驱动的迟滞
    startDistance: 6,
    stopDistance: 2.5,
    // 指令速度（格/tick）。本模块自己乘 IMPULSE_SCALE 打给载具
    speed: 0.26,
    // 朝向修正间隔：太快会和载具自己的转身动画打架
    faceIntervalTicks: 4,
    // 朝向偏差小于这个角度就不动载具 —— 每一次 teleport 都是一次扰动
    faceDeadZoneDeg: 25,
    // 远处补一层移速效果；近距离不补，免得贴脸时冲得太猛
    boostEnabled: true,
    boostDistance: 7,
    boostDurationTicks: 40,
    boostAmplifier: 1,
    // 上坡辅助：水平冲量推不上一格台阶，卡住了补一下向上的冲量。
    // 0.62 是"马这种大碰撞箱"能稳定踩上一格台阶的量；前三跳用它，
    // 还上不去就用 climbHopY * climbHopBoost 再猛一档（陡坡 / 两格坡）。
    climbSampleTicks: 8,
    climbMinMove: 0.4,
    climbHopY: 0.62,
    climbHopBoost: 1.5,
    climbHopCooldown: 5,
    climbHopMax: 10,
    // 跳满 climbHopMax 还没挪窝就作废重来，别让一次陡坡把她永久判死
    climbResetTicks: 60,
    debug: false,
};

const YAW_PER_RAD = 180 / Math.PI;

/** id -> entity。只放「骑乘模式明确开着」的单位。 */
const Tracked = new Map();

/** id -> { unit, left, next }。正在等下马生效的单位。 */
const Dismounting = new Map();

/** id -> true。当前正在被跟随驱动推的单位（阈值迟滞用）。 */
const Driving = new Set();

/** id -> 上次朝向修正的 tick。 */
const LastFace = new Map();

/** id -> { x, z } 平滑后的驱动速度（每 tick 施加到载具）。 */
const Drive = new Map();

/** id -> { x, z, t, tries, next }。上坡辅助的位移采样。 */
const Climb = new Map();

/** id -> 上次「试着坐下」的 tick（节流用）。 */
const SeatSeek = new Map();

function log(...args) {
    if (CONFIG.debug) {
        console.warn(...args);
    }
}

// 限流日志：上坡辅助这类"错了就变成马原地蹬腿"的地方不许静默。
const ErrCount = new Map();
function logErr(key, e, max = 3) {
    const n = (ErrCount.get(key) || 0) + 1;
    if (n > max) return;
    ErrCount.set(key, n);
    console.warn(`[MountFollow] 异常 ${key}: ${e}`);
}

function ridingOn(unit) {
    try {
        return unit.getComponent("minecraft:riding")?.entityRidingOn;
    } catch (_) {
        return undefined;
    }
}

/**
 * 主人解析：引擎 tameable 优先，动态属性 ownerId 只作补录。
 * 顺序不能反 —— ownerId 是「谁先碰写谁」，多人生存里会被别人写脏。
 */
function resolveOwner(unit) {
    try {
        const tameable = unit.getComponent("minecraft:tameable");
        const tamedId = tameable?.tamedToPlayerId;

        if (tamedId) {
            const player = world.getEntity(tamedId);

            if (player?.isValid) return player;
        }
    } catch (_) { /* 组件不可用 / 玩家离线 */ }

    try {
        const dpId = unit.getDynamicProperty("ownerId");

        if (typeof dpId === "string" && dpId.length > 0) {
            const player = world.getEntity(dpId);

            if (player?.isValid) return player;
        }
    } catch (_) { }

    return undefined;
}

function scan(nowTick) {
    const now = nowTick ?? system.currentTick;

    // 名单抄 manager 的登记表（全干员，零查询）；只留「骑乘模式明确开着」的那几只。
    // 判据是 `maid:mount_ride` tag（与 UI 同一个真值源，见 isMountModeOn）。
    refreshMaids(now);

    const seen = new Set();

    for (const [id, unit] of getMaids()) {
        try {
            if (!unit?.isValid) continue;
        } catch (_) {
            continue;
        }

        // 模式没开 → 直接跳过，**不许**发任何下马命令（整条未授权下马链是上马的元凶，见文件头）。
        if (!isMountModeOn(unit)) continue;

        seen.add(id);
        Tracked.set(id, unit);
    }

    for (const id of [...Tracked.keys()]) {
        if (!seen.has(id)) {
            Tracked.delete(id);
            Driving.delete(id);
            Drive.delete(id);
            LastFace.delete(id);
            Climb.delete(id);
            SeatSeek.delete(id);
        }
    }
}

function release(id) {
    Driving.delete(id);
    Drive.delete(id);
    LastFace.delete(id);
    Climb.delete(id);
}

/** 前方是不是"可以跨上去的台阶"：脚下那格实心、上面那格透气。
 *  两格高的墙跳上去也没用，交给 teleport 救援。
 *  查 0.9 / 1.4 两档：马的碰撞箱宽，差半格没贴上去时 1.1 那一档会读成空气。 */
function stepAhead(mount, dx, dz, dist) {
    try {
        const loc = mount.location;
        const dim = mount.dimension;
        const inv = 1 / (dist || 1);
        const fy = Math.floor(loc.y + 0.2);

        for (const ahead of [0.9, 1.4]) {
            const fx = Math.floor(loc.x + dx * inv * ahead);
            const fz = Math.floor(loc.z + dz * inv * ahead);

            const foot = dim.getBlock({ x: fx, y: fy, z: fz });
            const head = dim.getBlock({ x: fx, y: fy + 1, z: fz });

            if (!foot || !head) continue;
            if (foot.isAir || foot.isLiquid) continue;
            if (!head.isAir) continue;
            return true;
        }
        return false;
    } catch (e) {
        logErr("climb_step", e);
        return false;
    }
}

/** 上坡辅助：卡住 + 前方有台阶 → 补一小股向上的冲量。
 *  纯水平冲量没有"抬腿"，马会一直顶着台阶原地蹬。 */
function climbAssist(mount, id, dx, dz, dist, drive, nowTick) {
    const loc = mount.location;
    let rec = Climb.get(id);

    if (!rec) {
        Climb.set(id, { x: loc.x, z: loc.z, t: nowTick, tries: 0, next: 0 });
        return;
    }

    if (nowTick - rec.t < CONFIG.climbSampleTicks) return;

    const moved = Math.hypot(loc.x - rec.x, loc.z - rec.z);

    rec.x = loc.x;
    rec.z = loc.z;
    rec.t = nowTick;

    if (moved >= CONFIG.climbMinMove) {
        rec.tries = 0;
        return;
    }

    if (rec.tries >= CONFIG.climbHopMax) {
        // 跳满了还是没挪窝 → 隔 climbResetTicks 重开一轮。永久判死 = 永远爬不上去
        if (nowTick - rec.t >= (CONFIG.climbResetTicks || 60)) {
            rec.tries = 0;
            rec.next = 0;
        } else {
            return;
        }
    }
    if (nowTick < rec.next) return;
    if (!stepAhead(mount, dx, dz, dist)) return;

    rec.tries += 1;
    rec.next = nowTick + CONFIG.climbHopCooldown;
    rec.lastHop = nowTick;      // 救援判定看这个：正在爬坡就先别传送

    // 前几跳正常力度，连续跳不动说明坡更陡 → 再抬一档
    const hopY = rec.tries > 3
        ? CONFIG.climbHopY * (CONFIG.climbHopBoost || 1.5)
        : CONFIG.climbHopY;

    try {
        mount.applyImpulse({
            x: drive.x * IMPULSE_SCALE,
            y: hopY,
            z: drive.z * IMPULSE_SCALE,
        });
        log(`[MountFollow] ${mount.typeId} 上坡，补 ${hopY.toFixed(2)} 冲量（第 ${rec.tries} 次）`);
    } catch (e) {
        logErr("climb_hop", e);
    }
}

/** 最近刚补过向上冲量 = 正在爬坡，这时候别传送（传送会把"爬上去"变成"闪现过去"）。 */
function climbBusy(id, nowTick) {
    const rec = Climb.get(id);
    if (!rec || !rec.lastHop) return false;
    return nowTick - rec.lastHop < (CONFIG.climbResetTicks || 60);
}

// 船 / 竹筏 / 矿车归 vehicle_follow。🔴 必须先剥命名空间再比后缀，否则前缀带 boat/raft 会误判。
function isWaterOrRailVehicle(typeId) {
    const id = String(typeId).replace(/^minecraft:/, "");

    return id.endsWith("boat") || id.endsWith("raft") || id.endsWith("minecart");
}

// 只有生物载具吃冲量与脱困传送：有 health **且** 有 movement。
// 坐垫这类静态座两者皆无 → 只坐不推；船 / 矿车虽有 health 但归 vehicle_follow。
function isMobVehicle(e) {
    try {
        if (isWaterOrRailVehicle(e.typeId)) return false;
        return !!e.getComponent("minecraft:health") && !!e.getComponent("minecraft:movement");
    } catch (_) {
        return false;
    }
}

// 有 rideable + 有空位 + 不是自己 + 不骑同类 + 不是船/矿车。
// 🔴 不限定 families：坐垫大多不是 mob，加 `families:["mob"]` 会把坐垫整套漏掉。
function isSeatable(e, self) {
    if (!e || !e.isValid || e.id === self.id) return false;
    if (e.typeId === self.typeId) return false;            // 两只女仆互相骑会叠罗汉
    if (isWaterOrRailVehicle(e.typeId)) return false;      // 船 / 矿车归 vehicle_follow

    try {
        const rideable = e.getComponent("minecraft:rideable");

        if (!rideable) return false;

        const riders = rideable.getRiders?.() ?? [];
        const seats = rideable.seatCount ?? 1;

        return riders.length < seats;
    } catch (_) {
        return false;
    }
}

/** 4 格内最近的可坐实体（含坐垫）。 */
function findSeat(unit) {
    let list;

    try {
        list = unit.dimension.getEntities({
            location: unit.location,
            maxDistance: CONFIG.seatSearchRadius,
        });
    } catch (_) {
        return undefined;
    }

    const ul = unit.location;
    const maids = getMaids();
    let best;
    let bestSq = Infinity;

    for (const e of list) {
        if (!isSeatable(e, unit)) continue;
        // 不骑干员：同类同型已挡，但不同型（dm34 坐 dm35）也得挡，否则叠罗汉
        if (maids.has(e.id)) continue;

        const loc = e.location;
        const dx = loc.x - ul.x;
        const dy = loc.y - ul.y;
        const dz = loc.z - ul.z;
        const sq = dx * dx + dy * dy + dz * dz;

        if (sq < bestSq) {
            bestSq = sq;
            best = e;
        }
    }

    return best;
}

/*
 * 🔴 用 /ride 而不是让 find_mount 走过去：坐垫这种小目标 find_mount 选不出寻路落点。
 * 🔴 选择器必须带坐标：只靠 c=1 会挑到旁边座位已满的同型实体。
 */
function trySeat(unit, nowTick) {
    if (ridingOn(unit)) return;
    if (isPlayerMounted(unit)) return;                     // 玩家正骑着她 → 不许动

    const last = SeatSeek.get(unit.id) ?? -99999;

    if (nowTick - last < CONFIG.seatSeekRetryTicks) return;

    // 🔴 set 必须在 findSeat 之前：找不到座位也要进冷却，
    // 否则 SeatSeek 永不更新 → 每 tick 一次 getEntities(半径 4)。
    SeatSeek.set(unit.id, nowTick);

    if (isInCombat(unit, factionOf(unit))) return;

    const seat = findSeat(unit);

    if (!seat) return;

    const l = seat.location;
    const pos = `x=${l.x.toFixed(2)},y=${l.y.toFixed(2)},z=${l.z.toFixed(2)}`;

    try {
        unit.runCommand(`ride @s start_riding @e[type=${seat.typeId},${pos},r=1.4,c=1]`);
        log(`[MountFollow] ${unit.typeId} → 坐上 ${seat.typeId}`);
    } catch (_) { /* 座位被抢 / 实体刚消失 → 下一轮再试 */ }
}

function sendDismount(unit) {
    try {
        unit.runCommand("ride @s stop_riding");
    } catch (_) { /* 已经不在马上 / 命令失败 → 下一轮重试 */ }
}

/*
 * 立刻让她下马，并在之后约 2.4 秒内重试。由 UI 的「解除骑乘」调用。
 * 单发 `stop_riding` 有失败可能（载具旁边没有落点、区块刚加载等），表现为「点了解除骑乘，
 * 她还在上面」。同时 SAPI 直接摘 tag：`mount_off` 的 tag 移除走的是 queue_command，那条命令
 * 要是没跑成，模式判据就会一直读成「开着」。
 */
export function dismountNow(unit) {
    if (!unit || !unit.isValid) return;

    // 状态与投影一起关；再补一发 mount_off 摘组件组。
    setMountMode(unit, false);

    try {
        unit.triggerEvent("mount_off");
    } catch (_) { }

    Tracked.delete(unit.id);

    Dismounting.set(unit.id, {
        unit,
        left: CONFIG.dismountAttempts,
        next: system.currentTick,
    });

    sendDismount(unit);
    log(`[MountFollow] ${unit.typeId} → 下马`);
}

function pumpDismount(nowTick) {
    for (const [id, rec] of Dismounting) {
        const unit = rec.unit;

        if (!unit || !unit.isValid) {
            Dismounting.delete(id);
            continue;
        }

        const mount = ridingOn(unit);

        if (!mount || !mount.isValid) {
            Dismounting.delete(id);
            continue;
        }

        if (rec.left <= 0) {
            log(`[MountFollow] ${unit.typeId} 下马重试耗尽`);
            Dismounting.delete(id);
            continue;
        }

        if (nowTick < rec.next) continue;

        rec.left -= 1;
        rec.next = nowTick + CONFIG.dismountRetryTicks;
        sendDismount(unit);
    }
}

/*
 * 每 tick 对账 Tracked：模式被关掉、或实体失效的立刻出表。
 * scan 有 20 tick 周期，这中间若模式刚被关，pumpFollow 会继续推载具 —— 所以每 tick 校一次。
 * ⚠️ 本函数不含任何「上马」动作：`tryMount` 已整条删除，她不会再自己挑坐骑。
 */
function pumpMount() {
    for (const [id, unit] of Tracked) {
        try {
            if (!unit.isValid || !isMountModeOn(unit)) {
                Tracked.delete(id);
                release(id);
            }
        } catch (_) {
            Tracked.delete(id);
        }
    }
}

function yawToward(from, tx, tz) {
    const dx = tx - from.x;
    const dz = tz - from.z;

    if (Math.abs(dx) < 0.01 && Math.abs(dz) < 0.01) return undefined;

    // Bedrock：yaw 0 面向 +Z，90 面向 -X
    return Math.atan2(-dx, dz) * YAW_PER_RAD;
}

/*
 * 强行把载具转向目标。
 * 不用 `setRotation`：mob 的朝向由行为系统每 tick 重写（转头功能上已踩过），`teleport` 的
 * rotation 是引擎在位移之后写入的，能撑到下一个 AI 决策。传送到自身当前位置，不产生位移、
 * 不会把她甩下坐骑。
 * ⚠️ 必须带 `keepVelocity: true`：teleport 会清零载具速度，而跟随是靠逐 tick 冲量加速度的 ——
 * 每 4 tick 清一次就是「走三步顿一下」，视觉上和掉帧一样，加多少级速度 buff 都没用（buff 加的
 * 是上限，被清零的是当前速度）。偏差小于 25° 时干脆不转，少一次 teleport 就少一次扰动。
 */
function faceVehicle(mount, tx, tz) {
    const yaw = yawToward(mount.location, tx, tz);

    if (yaw === undefined) return;

    try {
        const now = mount.getRotation().y;
        let delta = yaw - now;

        while (delta > 180) delta -= 360;
        while (delta < -180) delta += 360;

        if (Math.abs(delta) < CONFIG.faceDeadZoneDeg) return;
    } catch (_) {
        // 读不到朝向就照转，宁可视差不要倒退走
    }

    try {
        mount.teleport(mount.location, {
            rotation: { x: 0, y: yaw },
            keepVelocity: true,
        });
    } catch (_) { }
}

/*
 * 跟随驱动：只在「跟随玩家」模式、非战斗、她自己骑在载具上时，把冲量直接打到载具身上。
 * 不走 main.js 的 ActiveMovers：那条通道是她的「走位引擎」，冲量必须落在她本人身上 —— 骑乘时
 * 打给载具会和群骑纷争之后的载具物理互相打架；跟随是另一件事，单独开一条通道。
 * 每 tick 施加一次，速度经 MAX_ACCEL 平滑；松手时只是不再加，交给载具自己的阻尼收住 ——
 * 直接 clearVelocity 会更顿。
 */
function pumpFollow(nowTick) {
    for (const [id, unit] of Tracked) {
        try {
            if (!unit.isValid) {
                release(id);
                Tracked.delete(id);
                continue;
            }

            const mount = ridingOn(unit);

            if (!mount || !mount.isValid) {
                release(id);
                continue;
            }

            // 静态座 / 船 / 矿车整块让位（判据见 isMobVehicle）
            if (!isMobVehicle(mount)) {
                release(id);
                continue;
            }

            if (Dismounting.has(id) || isPlayerMounted(unit)) {
                release(id);
                continue;
            }

            // 战斗：走位归引擎（mount_pathing + 攻击行为），这里整块让位。
            if (isInCombat(unit, factionOf(unit))) {
                release(id);
                continue;
            }

            // 硬门控：跟随才推（UI 的 mode=0，或 UI 没写过时背包里有 maid_command /
            // follow_command）。随机 / 巡逻一律松手。
            if (!isFollowing(unit)) {
                release(id);
                continue;
            }

            const owner = resolveOwner(unit);

            if (!owner || !owner.isValid || owner.dimension.id !== unit.dimension.id) {
                release(id);
                continue;
            }

            const dx = owner.location.x - unit.location.x;
            const dz = owner.location.z - unit.location.z;
            const dist = Math.sqrt(dx * dx + dz * dz);

            // 先过「要不要驱动」这道闸，再谈救援 ——
            // 她乖乖停在主人旁边（dist < startDistance）时马本来就不该动，
            // 这时候去判「1.5 秒没挪窝」会把站着不动的马当成卡住，一有坎就乱传。
            if (!Driving.has(id)) {
                if (dist < CONFIG.startDistance) continue;

                Driving.add(id);
            } else if (dist <= CONFIG.stopDistance) {
                release(id);
                continue;
            }

            // 脱困：离主人太远 / 正在赶路却卡住且前方有坎 → 只把马传送过去
            // （她跟着走，两个都传会直接断骑乘）。由 vehicle_follow 统一实现，船也用它。
            // 只在真的「追不上」（超过 startDistance）时启用：贴脸停着的马不算卡住。
            // ⚠ 刚补过爬坡冲量时先不传送 —— 让她自己爬上去，别打断成"闪现"。
            if (dist > CONFIG.startDistance
                && !climbBusy(id, nowTick)
                && checkVehicleRescue(mount, owner, nowTick)) {
                release(id);
                continue;
            }

            const inv = 1 / (dist || 1);

            // 越近越慢，避免贴到主人身上再被推开
            const fade = Math.min(1, (dist - CONFIG.stopDistance) / CONFIG.startDistance);
            const speed = CONFIG.speed * (0.35 + 0.65 * fade);

            let drive = Drive.get(id);

            if (!drive) {
                drive = { x: 0, z: 0 };
                Drive.set(id, drive);
            }

            drive.x = approachStep(drive.x, dx * inv * speed, MAX_ACCEL);
            drive.z = approachStep(drive.z, dz * inv * speed, MAX_ACCEL);

            try {
                mount.applyImpulse({
                    x: drive.x * IMPULSE_SCALE,
                    y: 0,
                    z: drive.z * IMPULSE_SCALE,
                });
            } catch (e) {
                logErr("drive_impulse", e);
            }

            // 顶着台阶时补一下向上的冲量（放在救援之前，多数情况不用传送）
            climbAssist(mount, id, dx, dz, dist, drive, nowTick);

            // 朝向：马头必须冲着玩家。
            // 载具用 teleport 的 rotation（AI 每 tick 重写 setRotation）；
            // 她自己只能 setRotation —— 对骑手 teleport 会直接断骑乘。
            const lastFace = LastFace.get(id) ?? -99999;

            if (nowTick - lastFace >= CONFIG.faceIntervalTicks) {
                LastFace.set(id, nowTick);

                faceVehicle(mount, owner.location.x, owner.location.z);

                const yaw = yawToward(unit.location, owner.location.x, owner.location.z);

                if (yaw !== undefined) {
                    try {
                        unit.setRotation({ x: 0, y: yaw });
                    } catch (_) { }
                }
            }

            // 远处补一层 speed：载具的 movement 有上限，纯冲量顶不上去。
            if (CONFIG.boostEnabled && dist > CONFIG.boostDistance) {
                const opts = {
                    amplifier: CONFIG.boostAmplifier,
                    showParticles: false,
                };

                try {
                    mount.addEffect("speed", CONFIG.boostDurationTicks, opts);
                } catch (_) { }

                try {
                    unit.addEffect("speed", CONFIG.boostDurationTicks, opts);
                } catch (_) { }
            }

            log(`[MountFollow] ${unit.typeId} on ${mount.typeId} → ${dist.toFixed(1)} 格，speed=${speed.toFixed(2)}`);
        } catch (_) {
            // 单个单位异常不拖垮整轮
        }
    }
}

/** 速度平滑：每 tick 最多变 maxDelta，避免第一拍就把载具抽出去。 */
function approachStep(cur, target, maxDelta) {
    const diff = target - cur;

    if (diff > maxDelta) return cur + maxDelta;
    if (diff < -maxDelta) return cur - maxDelta;

    return target;
}

function tick() {
    const nowTick = system.currentTick;

    pumpDismount(nowTick);
    pumpMount();

    // 4 格内直接落座，只遍历 Tracked（mode 开着的）
    for (const [, unit] of Tracked) {
        try {
            trySeat(unit, nowTick);
        } catch (_) { }
    }

    pumpFollow(nowTick);
}

/*
 * part：二分排查时用过的参数，现已无分支（保持签名兼容旧调用）。
 */
export function initMountFollow() {
    scan(system.currentTick);

    system.runInterval(() => scan(system.currentTick), CONFIG.scanIntervalTicks);

    // 跟随的冲量必须每 tick —— 它是按拍累加的。
    // 这一条路径只遍历 Tracked（通常 0-3 只），空转成本可以忽略。
    system.runInterval(tick, 1);

    console.warn("[MountFollow] 骑乘已加载：4 格落座 + 跟随推载具（无自动上马、无自动下马）");
}
