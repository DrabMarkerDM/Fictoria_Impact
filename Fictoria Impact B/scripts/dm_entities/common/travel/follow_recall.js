/*
 * follow_recall.js — 跟随模式的通用基础设施：模式判定 / 主人解析 / 落点查找 / 超距召回。
 * 单独成文件的理由：这些与载具无关，走路/骑马/坐船都要用，塞进 vehicle_follow 就得每加一种
 * 载具抄一遍。导出：`isFollowMode(unit)` 只看 UI 的 `fictoria_ui:mode`；`isFollowing(unit)` 是
 * 完整判据（UI 跟随 或 背包里有该干员的指令物品）；`resolveOwner(unit)`；`findLandingSpot(entity)`
 * （主人附近无可站地面时返回 undefined，调用方必须放弃传送）；
 * `refreshMaids() / getMaids()` 干员表（船跟随 / 骑马跟随 / 召回共用）。名单不自己扫：取自 manager
 * 的登记表（maid_registry.js 的 FEATURE_TYPES.friendly = DmTargetRegistry 全量干员），
 * 由 attackable_target_manager 每 5 tick 顺手登记。
 * 召回规则：跟随 + 没坐在载具上 + 离主人 > 38 格 → 传送到主人旁边。**全干员生效**，38 格只是兜底：
 * 引擎 `follow_owner` 14~20 格就先瞬移一次，只有 follow 组被摘掉的状态（采集 / 做饭 / 坐下）才轮得到它。
 * 🔴 传送前必须先找到可站落点（同层 → 主人脚下 → 正下方 landingMaxDrop 格）；找不到就不传 ——
 * 主人用创造飞行 / 鞘翅在天上时，旧实现在同层扫描落空后兜底到「主人所在高度」，等于把她扔进半空摔死。
 * 落点探测节奏：超距后每 tickIntervalTicks(5) 查一次；主人悬空找不到落点时，同样按
 * recallCooldownTicks(100=5s) 才重探一次地面 —— 这个 5 秒是刻意的，兼顾性能，别再调短。
 *
 * ⚠️ resolveOwner 的两路：`minecraft:tameable` 在 `ta` 组里，`on_tame` 第一件事就是 remove 它，
 * 所以驯服后这个组件其实不存在，实际全靠 `ownerId` 动态属性（manager 在 on_tame / 交互 / 受击
 * 三处补录）。保留 tameable 那一路只为兼容没摘组的老存档实体。
 * ⚠️ 坐在载具上时必须跳过：骑手 teleport 会直接打断骑乘关系（她自己掉下马）；载具的远距
 * 由 vehicle_follow 的 checkVehicleRescue 传载具（骑手跟着走）。
 * 需要这一层是因为 JSON 的 `minecraft:behavior.follow_owner` 只负责「走」，没有超距兜底 ——
 * 掉进峡谷、绕到山背面、卡在树另一侧时它会一直「正在前往」，表现为「女仆走丢了」。
 */
import { system, world } from "@minecraft/server";
// 名单的唯一来源：manager 的登记表（全干员），本文件不再自己 getEntities
import { FEATURE_TYPES, forEachUnitOfTypes } from "../core/maid_registry.js";

/** 和 fictoria_ui.js 的 MODE / DP 保持一致（那边没导出，照抄字面量）。 */
const MODE_FOLLOW = 0;
const MODE_RANDOM = 1;
const MODE_PATROL = 2;
const DP_MODE = "fictoria_ui:mode";

/**
 * 各干员的「跟随指令物品」。与 fictoria_ui 的 commandItemOverrides / defaultCommandItem 同源：
 * dm34 系用 maid_command，其余一律 follow_command（JSON 的 `follow_test` 传感器也是这个判据）。
 * ⚠️ 新增例外表时两边一起改，`tools/dm34/test_registry.mjs` 有静态断言盯着。
 */
const COMMAND_OVERRIDES = {
    "player:dm34": "item:maid_command",
    "player:dm34_1": "item:maid_command",
};
const DEFAULT_COMMAND = "item:follow_command";

const CONFIG = {
    /** 干员表重建周期（同时重算跟随标志） */
    scanIntervalTicks: 20,
    /** 召回检查周期（tick）。5 = 0.25 秒，传送这种低频事件足够了 */
    tickIntervalTicks: 5,
    /** 超过这个距离就传送 */
    recallDistance: 38,
    /**
     * 两次召回之间的冷却（tick）。100 = 5 秒。
     * 有双重作用：① 防「刚落地又被判超距」（跨维度边界 / 读位置延迟）；
     * ② 主人悬空找不到落点时，同时充当地面重探间隔 —— 主人在飞的那段时间，
     *    每次重探都是一轮 getBlock（同层 24 格 × 3 + 正下方 16 层 × 3，最坏约 120 次）。
     * 🔴 别为了「更灵敏」缩短这个值：曾试过 60(3s) + 独立 20(1s) 重探，主人在飞时
     *    地面扫描频率翻 5 倍，实测性能开销不可接受，已回退。要快应该动 follow_owner 的
     *    跟随距离或 tickIntervalTicks，不是这里。
     */
    recallCooldownTicks: 100,
    /**
     * 主人悬空时向下找落点的最大深度（格）。超过这个高度差就判定她在飞，
     * 这次不召回 —— 把她传到几十格下面或半空都不如让她留在原地。
     */
    landingMaxDrop: 16,
    debug: false,
};

/** id -> 干员实体 */
const Maids = new Map();

/** id -> 是否跟随（每 scanIntervalTicks 重算一次；tick 侧只读这个 Map） */
const FollowFlags = new Map();

/** id -> { at, has }：指令物品判定缓存（容器没有变化事件，只能轮询） */
const ItemCache = new Map();

let lastScanTick = -99999;
let lastTick = -99999;

/** id -> 上次召回时刻（currentTick 轴）；传不传都会写，见 recall() */
const RecallAt = new Map();

function log(...args) {
    if (CONFIG.debug) {
        console.warn(...args);
    }
}

/** 这只干员判跟随用哪枚道具（与 fictoria_ui 的 commandIdOf 同源） */
function commandItemOf(typeId) {
    return COMMAND_OVERRIDES[typeId] ?? DEFAULT_COMMAND;
}

/** 背包里有没有那枚指令物品。dm3/dm12 是 horse 型容器（0 号马鞍位），扫全格无副作用。 */
function hasCommandItem(unit) {
    const want = commandItemOf(unit.typeId);
    if (!want) return false;

    let inv;
    try {
        inv = unit.getComponent("minecraft:inventory")?.container;
    } catch (_) {
        return false;
    }
    if (!inv) return false;

    try {
        for (let i = 0; i < inv.size; i++) {
            const it = inv.getItem(i);
            if (it && it.typeId === want) return true;
        }
    } catch (_) {
        return false;
    }
    return false;
}

/** 只看 UI 写的模式 */
export function isFollowMode(unit) {
    try {
        return unit.getDynamicProperty(DP_MODE) === MODE_FOLLOW;
    } catch (_) {
        return false;
    }
}

/**
 * 「她在跟随」的完整判据：
 *   ① UI 写过 mode=0 → 跟随
 *   ② UI 写过 mode=1/2 → 明确不跟随（随机 / 巡逻本来就该跑远，不能拉回来）
 *   ③ UI 从没写过（undefined）→ 看引擎的 follow_owner 组，再看背包里的指令物品
 *      —— 覆盖「拿 follow_command / maid_command 直接切跟随、没经 UI」的老玩家，
 *         以及 dm3 / dm12 这类用原版 order 走的干员。
 * 结果缓存在 FollowFlags（refreshMaids 每 20 tick 重算），tick 侧零容器读。
 */
function computeFollowing(unit, nowTick) {
    let mode;
    try {
        mode = unit.getDynamicProperty(DP_MODE);
    } catch (_) {
        return false;
    }

    if (mode === MODE_FOLLOW) return true;
    if (mode === MODE_RANDOM || mode === MODE_PATROL) return false;

    // UI 没写过（老存档 / 原版 order 直接切的），与 fictoria_ui.isFollowing 同判据：
    // ① 引擎的 follow_owner 组还在 = 跟随（dm34 采集 / 做饭 / 坐下会把这个组摘掉）
    try {
        if (unit.hasComponent("minecraft:behavior.follow_owner")) return true;
    } catch (_) { }

    // ② 组还没挂上也可能是刚切过来（事件延迟）：看背包里的指令物品
    const cached = ItemCache.get(unit.id);
    if (cached !== undefined && nowTick - cached.at < CONFIG.scanIntervalTicks) return cached.has;

    const has = hasCommandItem(unit);
    ItemCache.set(unit.id, { at: nowTick, has });
    return has;
}

/** 她现在是不是跟随（UI 或指令物品）。未进表的实体即时算一次，不进缓存。 */
export function isFollowing(unit) {
    let id;
    try {
        id = unit.id;
    } catch (_) {
        return false;
    }

    const cached = FollowFlags.get(id);
    if (cached !== undefined) return cached;

    return computeFollowing(unit, system.currentTick);
}

/**
 * 主人解析：引擎 tameable 优先，动态属性 ownerId 只作补录。
 * 顺序不能反 —— ownerId 是「谁先碰写谁」，多人生存里会被别人写脏。
 */
export function resolveOwner(unit) {
    try {
        const tamedId = unit.getComponent("minecraft:tameable")?.tamedToPlayerId;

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

/** 八个水平方向。角度序列与旧实现一致，保证同层命中结果逐格相同。 */
const DIRS8 = Array.from({ length: 8 }, (_, i) => (Math.PI / 4) * i);

/**
 * 在 y 这一层的水平面上找一格能站的地面。
 * 判据与 maid_manager 的岩浆传送对齐：脚、头两格是空气，脚下那格实心且**不是液体**
 * （`isLiquid` 同时覆盖水与岩浆，所以岩浆池不会被当落点），三格还必须都 isValid。
 * radius=0 时只试正下方一格（向下探测用，读取次数恒定）。
 * @returns {{x:number,y:number,z:number}|undefined}
 */
function scanLayerAt(dim, cx, cz, y, radii) {
    for (const radius of radii) {
        const count = radius === 0 ? 1 : 8;

        for (let i = 0; i < count; i++) {
            const angle = DIRS8[i];
            const x = Math.floor(cx + Math.cos(angle) * radius);
            const z = Math.floor(cz + Math.sin(angle) * radius);

            try {
                const feet = dim.getBlock({ x, y, z });
                const head = dim.getBlock({ x, y: y + 1, z });
                const ground = dim.getBlock({ x, y: y - 1, z });

                // 未加载区块/越界会得到 undefined 或 isValid=false 的 Block，三格都得真实可读
                if (!feet?.isValid || !head?.isValid || !ground?.isValid) continue;
                if (!feet.isAir || !head.isAir) continue;
                if (ground.isAir || ground.isLiquid) continue;

                return { x: x + 0.5, y, z: z + 0.5 };
            } catch (_) {
                // 该格不可读（未加载区块）→ 换下一个
            }
        }
    }

    return undefined;
}

/**
 * 在目标实体周围找一格能站的地面。
 * ① 同层：2 → 3 → 1 格，八个方向 —— 主人站在开阔地上时必中，行为与旧版逐格一致；
 * ② 同层全落空但**主人自己脚下是实心**（窄坑 / 竖井 / 贴墙，八方向都被挡住）→
 *    直接落她所在位置，与旧版兜底完全相同；
 * ③ 主人脚下是空气 = 她悬空（创造飞行 / 鞘翅滑翔 / 跳跃下落中）→ 只在正下方逐层下探，
 *    最多 CONFIG.landingMaxDrop 格；
 * ④ 仍无可站面 → 返回 undefined，调用方**必须**放弃传送。
 *
 * 🔴 绝不能用 `{ y: base.y }` 兜底。那一行等于把实体放在主人所在的高度上：
 *    主人飞在天上时，女仆就凭空出现在半空，随后摔落伤害直接打死。这是「创造模式飞行 /
 *    鞘翅」下摔死的唯一成因 —— 同层扫描全落空后必须有"不传"这个出口。
 *
 * @returns {{x:number,y:number,z:number}|undefined}
 */
export function findLandingSpot(entity) {
    const base = entity.location;
    const dim = entity.dimension;
    const startY = Math.floor(base.y);

    // ① 同层（旧逻辑）
    const sameLayer = scanLayerAt(dim, base.x, base.z, startY, [2, 3, 1]);

    if (sameLayer) return sameLayer;

    // ② 脚下是实心 → 她站在地上，只是周围都被挡死；落她脚下即可
    try {
        const ground = dim.getBlock({ x: Math.floor(base.x), y: startY - 1, z: Math.floor(base.z) });

        if (ground?.isValid && !ground.isAir && !ground.isLiquid) {
            return { x: base.x, y: base.y, z: base.z };
        }
    } catch (_) { /* 未加载区块，交给 ③ */ }

    // ③ 悬空：正下方逐层下探
    for (let dy = 1; dy <= CONFIG.landingMaxDrop; dy++) {
        const below = scanLayerAt(dim, base.x, base.z, startY - dy, [0]);

        if (below) return below;
    }

    // ④ 在飞 / 虚空上方
    return undefined;
}

/*
 * 重建干员表：名单直接取 manager 的登记表（FEATURE_TYPES.friendly = 配置表全量干员），零查询。
 * 登记表每 5 tick 全量重建一次，实体引用本来就是新鲜的；这里 20 tick 同步一次：
 * ① 把「已不在表里」的 id 连同召回冷却一起清掉 ② 顺手重算各自的跟随标志（containers 只能轮询）。
 */
export function refreshMaids(nowTick) {
    if (nowTick - lastScanTick < CONFIG.scanIntervalTicks) return;
    lastScanTick = nowTick;

    const seen = new Set();

    forEachUnitOfTypes(FEATURE_TYPES.friendly, (unit) => {
        let id;
        try {
            id = unit.id;
        } catch (_) {
            return;
        }
        seen.add(id);
        Maids.set(id, unit);
        FollowFlags.set(id, computeFollowing(unit, nowTick));
    });

    for (const id of [...Maids.keys()]) {
        if (!seen.has(id)) {
            Maids.delete(id);
            RecallAt.delete(id);
            FollowFlags.delete(id);
            ItemCache.delete(id);
        }
    }
}

/** 当前干员表（只读）。调用方需要最新数据时先调 refreshMaids(nowTick)。 */
export function getMaids() {
    return Maids;
}

function ridingOn(unit) {
    try {
        return unit.getComponent("minecraft:riding")?.entityRidingOn;
    } catch (_) {
        return undefined;
    }
}

function recall(unit, owner, nowTick) {
    const last = RecallAt.get(unit.id) ?? -99999;

    if (nowTick - last < CONFIG.recallCooldownTicks) return false;

    const spot = findLandingSpot(owner);

    // 传不传都记冷却：主人在飞的时候反复重扫地面没有意义 —— 一轮扫描是 getBlock 密集操作
    RecallAt.set(unit.id, nowTick);

    // 主人附近（含正下方 landingMaxDrop 格）没有可站地面 → 她在天上，这次不传。
    // 硬传只会让她出现在半空摔死，留在原地等她落地更安全。
    if (!spot) {
        log(`[FollowRecall] ${unit.typeId} 跳过召回 (${unit.id})：主人周围无可站落点`);
        return false;
    }

    try {
        unit.teleport(spot, { dimension: owner.dimension });
        log(`[FollowRecall] ${unit.typeId} 超距召回 (${unit.id})`);
        return true;
    } catch (e) {
        log(`[FollowRecall] ${unit.typeId} 召回失败: ${e}`);
        return false;
    }
}

function tick() {
    const nowTick = system.currentTick;

    if (nowTick === lastTick) return;
    lastTick = nowTick;

    refreshMaids(nowTick);

    for (const [id, unit] of Maids) {
        try {
            if (!unit?.isValid) {
                Maids.delete(id);
                RecallAt.delete(id);
                continue;
            }

            // 跟随才召回：随机 / 巡逻本来就该跑远；UI 没写过 mode 的看指令物品
            if (!isFollowing(unit)) continue;

            // 坐在载具上绝对不传 —— 会断骑乘，交给载具那边传
            const mount = ridingOn(unit);

            if (mount && mount.isValid) continue;

            const owner = resolveOwner(unit);

            if (!owner || !owner.isValid) continue;
            // 跨维度（主人进了下界）不处理：那是传送门的事，硬传会把人拉回来
            if (owner.dimension.id !== unit.dimension.id) continue;

            const dx = owner.location.x - unit.location.x;
            const dz = owner.location.z - unit.location.z;
            const dist = Math.hypot(dx, dz);

            if (dist <= CONFIG.recallDistance) continue;

            recall(unit, owner, nowTick);
        } catch (_) {
            // 单只异常不拖垮整轮
        }
    }
}

export function initFollowRecall() {
    system.runInterval(tick, CONFIG.tickIntervalTicks);

    // 启动横幅默认打开；其余召回日志仍归 CONFIG.debug
    console.warn("[FollowRecall] 跟随超距召回（38 格）已加载");
}
