export const USER_ROLES = {
  CUSTOMER: "customer",
  STORE_USER: "store_user",
  DRIVER: "driver",
  SHIPPING_COMPANY: "shipping_company",
  ADMIN: "admin",
} as const;
export type UserRole = (typeof USER_ROLES)[keyof typeof USER_ROLES];

export const MULTI_DEVICE_ROLES: ReadonlySet<UserRole> = new Set([
  USER_ROLES.STORE_USER,
  USER_ROLES.SHIPPING_COMPANY,
]);

export const STORE_STAFF_ROLES = {
  OWNER: "owner",
} as const;
export type StoreStaffRole = (typeof STORE_STAFF_ROLES)[keyof typeof STORE_STAFF_ROLES];

export const STORE_JOIN_REQUEST_STATUSES = {
  PENDING: "pending",
  APPROVED: "approved",
  REJECTED: "rejected",
} as const;
export type StoreJoinRequestStatus =
  (typeof STORE_JOIN_REQUEST_STATUSES)[keyof typeof STORE_JOIN_REQUEST_STATUSES];

export const VEHICLE_TYPES = {
  BICYCLE: "bicycle",
  MOTORCYCLE: "motorcycle",
  CAR: "car",
} as const;
export type VehicleType = (typeof VEHICLE_TYPES)[keyof typeof VEHICLE_TYPES];

export const DEVICE_PLATFORMS = {
  ANDROID: "android",
  IOS: "ios",
  WEB: "web",
} as const;
export type DevicePlatform = (typeof DEVICE_PLATFORMS)[keyof typeof DEVICE_PLATFORMS];

export const UNIT_TYPES = {
  PIECE: "piece",
  KG: "kg",
  GRAM: "gram",
  PACK: "pack",
  AMOUNT_PACK: "amount_pack",
} as const;
export type UnitType = (typeof UNIT_TYPES)[keyof typeof UNIT_TYPES];

export const DISCOUNT_TYPES = {
  NONE: "none",
  PERCENTAGE: "percentage",
  FIXED: "fixed",
} as const;
export type DiscountType = (typeof DISCOUNT_TYPES)[keyof typeof DISCOUNT_TYPES];

export const MANUAL_STORE_OVERRIDES = {
  AUTO: "auto",
  FORCE_CLOSED: "force_closed",
  FORCE_OPEN: "force_open",
} as const;
export type ManualStoreOverride = (typeof MANUAL_STORE_OVERRIDES)[keyof typeof MANUAL_STORE_OVERRIDES];

export const MASTER_PRODUCT_SOURCES = {
  SEED: "seed",
  ADMIN: "admin",
  OPEN_FOOD_FACTS: "open_food_facts",
  CSV_IMPORT: "csv_import",
} as const;
export type MasterProductSource = (typeof MASTER_PRODUCT_SOURCES)[keyof typeof MASTER_PRODUCT_SOURCES];

export const MASTER_PRODUCT_STATUSES = {
  PENDING_REVIEW: "pending_review",
  APPROVED: "approved",
  REJECTED: "rejected",
} as const;
export type MasterProductStatus = (typeof MASTER_PRODUCT_STATUSES)[keyof typeof MASTER_PRODUCT_STATUSES];

export const PARENT_ORDER_STATUSES = {
  AWAITING_STORES: "awaiting_stores",
  READY_FOR_DRIVER: "ready_for_driver",
  DRIVER_ASSIGNED: "driver_assigned",
  IN_PICKUP: "in_pickup",
  OUT_FOR_DELIVERY: "out_for_delivery",
  DELIVERED: "delivered",
  RETURNING: "returning",
  RETURNED: "returned",
  CANCELLED: "cancelled",
} as const;
export type ParentOrderStatus = (typeof PARENT_ORDER_STATUSES)[keyof typeof PARENT_ORDER_STATUSES];

export const CUSTOMER_DISPLAY_STATUSES = {
  PREPARING_ORDER: "preparing_order",
  OUT_FOR_DELIVERY: "out_for_delivery",
  DELIVERED: "delivered",
  CANCELLED: "cancelled",
} as const;
export type CustomerDisplayStatus = (typeof CUSTOMER_DISPLAY_STATUSES)[keyof typeof CUSTOMER_DISPLAY_STATUSES];

export const CUSTOMER_ORDER_FILTERS = {
  ACTIVE: "active",
  COMPLETED: "completed",
  CANCELLED: "cancelled",
} as const;
export type CustomerOrderFilter = (typeof CUSTOMER_ORDER_FILTERS)[keyof typeof CUSTOMER_ORDER_FILTERS];

export const CUSTOMER_TIMELINE_STATUSES = {
  PREPARING_ORDER: "preparing_order",
  OUT_FOR_DELIVERY: "out_for_delivery",
  DELIVERED: "delivered",
  CANCELLED: "cancelled",
} as const;
export type CustomerTimelineStatus = (typeof CUSTOMER_TIMELINE_STATUSES)[keyof typeof CUSTOMER_TIMELINE_STATUSES];

export const STOP_STATUSES = {
  AWAITING_STORE: "awaiting_store",
  ACCEPTED: "accepted",
  REJECTED: "rejected",
  TIMED_OUT: "timed_out",
  DRIVER_ARRIVED: "driver_arrived",
  PICKED_UP: "picked_up",
  RETURNING: "returning",
  RETURNED: "returned",
  EMERGENCY_CANCELLED: "emergency_cancelled",
  CUSTOMER_CANCELLED: "customer_cancelled",
} as const;
export type StopStatus = (typeof STOP_STATUSES)[keyof typeof STOP_STATUSES];

/**
 * The answer the customer gives once at checkout about an item a store cannot supply: find a similar
 * item instead, or take the item off and refund it. The answer is stored on the order so the
 * platform never has to ask the same question again.
 */
export const SUBSTITUTION_PREFERENCES = {
  REFUND: "refund",
  SUBSTITUTE: "substitute",
} as const;
export type SubstitutionPreference =
  (typeof SUBSTITUTION_PREFERENCES)[keyof typeof SUBSTITUTION_PREFERENCES];

/**
 * Life of one item decision: applied automatically with the substitute, or refunded.
 */
export const SUBSTITUTION_DECISION_STATUSES = {
  APPLIED: "applied",
  REFUNDED: "refunded",
} as const;
export type SubstitutionDecisionStatus =
  (typeof SUBSTITUTION_DECISION_STATUSES)[keyof typeof SUBSTITUTION_DECISION_STATUSES];

/**
 * Why a stop left the order. Every cancellation records one of these, so the money can follow the
 * fault: a store that rejected before accepting earns nothing, a store that came up short after
 * accepting is paid for what it supplied, and a part cancelled by the platform or the customer
 * still owes the store what it prepared.
 */
export const STOP_CANCEL_REASONS = {
  STORE_REJECTED: "store_rejected",
  STORE_SHORT: "store_short",
  PLATFORM: "platform",
  CUSTOMER: "customer",
} as const;
export type StopCancelReason = (typeof STOP_CANCEL_REASONS)[keyof typeof STOP_CANCEL_REASONS];

export const OTP_TYPES = {
  PICKUP: "pickup",
  RETURN: "return",
} as const;
export type OtpType = (typeof OTP_TYPES)[keyof typeof OTP_TYPES];

export const DELIVERY_FAILURE_REASONS = {
  CUSTOMER_REFUSED: "customer_refused",
  CUSTOMER_NO_ANSWER: "customer_no_answer",
  DRIVER_ISSUE: "driver_issue",
  STORE_ISSUE: "store_issue",
  OTHER: "other",
} as const;
export type DeliveryFailureReason = (typeof DELIVERY_FAILURE_REASONS)[keyof typeof DELIVERY_FAILURE_REASONS];

export const LEDGER_ENTRY_TYPES = {
  STORE_PAYOUT_CASH: "store_payout_cash",
  STORE_PAYOUT_REVERSED: "store_payout_reversed",
  CUSTOMER_COLLECT_CASH: "customer_collect_cash",
  COMMISSION_ACCRUED: "commission_accrued",
  COMMISSION_REVERSED_RETURN: "commission_reversed_return",
  DELIVERY_FEE_ACCRUED: "delivery_fee_accrued",
  CUSTOMER_DEBT_ADDED: "customer_debt_added",
  CUSTOMER_DEBT_SETTLED: "customer_debt_settled",
  /**
   * What the platform owes a store that prepared its part of an order the customer then cancelled.
   * No driver reaches that store, so the cash payout cannot happen at a pickup and the debt is
   * recorded here for the admin to settle. Never part of a shipping company's claim.
   */
  STORE_PAYOUT_OWED: "store_payout_owed",
} as const;
export type LedgerEntryType = (typeof LEDGER_ENTRY_TYPES)[keyof typeof LEDGER_ENTRY_TYPES];

/**
 * Ledger entry types a shipping company hands over to the platform, and so the ones a commission
 * claim covers: the platform commission accrued on that company's deliveries, less the commission
 * reversed when the goods came back, plus any customer debt the driver collected on the platform's
 * behalf. The delivery fee is the company's own revenue, so delivery_fee_accrued is never claimed
 * and keeps commission_claim_id = NULL. Driver cash custody entries (customer_collect_cash,
 * store_payout_cash, store_payout_reversed) and open receivables (customer_debt_added) likewise
 * stay out of a claim.
 */
export const COMMISSION_CLAIM_ENTRY_TYPES = [
  LEDGER_ENTRY_TYPES.COMMISSION_ACCRUED,
  LEDGER_ENTRY_TYPES.COMMISSION_REVERSED_RETURN,
  LEDGER_ENTRY_TYPES.CUSTOMER_DEBT_SETTLED,
] as const;

/** Serialises claim review, so two admins cannot settle the same claim twice. */
export const COMMISSION_CLAIM_REVIEW_ADVISORY_LOCK_ID = 9_001_001;

export const COMMISSION_CLAIM_STATUSES = {
  PENDING: "pending",
  ACCEPTED: "accepted",
  REJECTED: "rejected",
} as const;
export type CommissionClaimStatus =
  (typeof COMMISSION_CLAIM_STATUSES)[keyof typeof COMMISSION_CLAIM_STATUSES];

export const ORDER_ISSUE_TYPES = {
  MISSING_ITEM: "missing_item",
  DAMAGED: "damaged",
  EXPIRED: "expired",
  WRONG_ITEM: "wrong_item",
} as const;
export type OrderIssueType = (typeof ORDER_ISSUE_TYPES)[keyof typeof ORDER_ISSUE_TYPES];

export const ORDER_ISSUE_STATUSES = {
  OPEN: "open",
  UNDER_REVIEW: "under_review",
  RESOLVED: "resolved",
  REJECTED: "rejected",
} as const;
export type OrderIssueStatus = (typeof ORDER_ISSUE_STATUSES)[keyof typeof ORDER_ISSUE_STATUSES];

/**
 * Stop statuses that mean the driver has already taken goods from that store. From the first pickup
 * on, the order cannot be handed to another driver: he is carrying someone's stock.
 */
export const GOODS_TAKEN_STOP_STATUSES = [
  "picked_up",
  "returning",
  "returned",
] as const;

export const CAIRO_TIMEZONE = "Africa/Cairo";
/**
 * The 27 Egyptian governorates, the source for the governorate dropdown and for matching what the
 * geocoder returns (which spells them several different ways). `aliases` only exist for matching;
 * the app shows nameAr/nameEn.
 */
export const EGYPT_GOVERNORATES = [
  { code: "cairo", nameAr: "القاهرة", nameEn: "Cairo", aliases: ["Cairo Governorate"] },
  { code: "giza", nameAr: "الجيزة", nameEn: "Giza", aliases: ["Gizeh"] },
  { code: "alexandria", nameAr: "الإسكندرية", nameEn: "Alexandria", aliases: ["Iskandariya"] },
  { code: "dakahlia", nameAr: "الدقهلية", nameEn: "Dakahlia", aliases: ["Daqahlia", "Dakahleya"] },
  { code: "sharqia", nameAr: "الشرقية", nameEn: "Sharqia", aliases: ["Sharkia", "Ash Sharqiyah"] },
  { code: "qalyubia", nameAr: "القليوبية", nameEn: "Qalyubia", aliases: ["Qaliubiya", "Kalyoubia"] },
  { code: "gharbia", nameAr: "الغربية", nameEn: "Gharbia", aliases: ["Gharbiya"] },
  { code: "monufia", nameAr: "المنوفية", nameEn: "Monufia", aliases: ["Menoufia", "Monufiya"] },
  { code: "beheira", nameAr: "البحيرة", nameEn: "Beheira", aliases: ["Behera", "Al Buhayrah"] },
  { code: "kafr_el_sheikh", nameAr: "كفر الشيخ", nameEn: "Kafr El Sheikh", aliases: ["Kafr ash Shaykh"] },
  { code: "damietta", nameAr: "دمياط", nameEn: "Damietta", aliases: ["Dumyat"] },
  { code: "port_said", nameAr: "بورسعيد", nameEn: "Port Said", aliases: ["Bur Said"] },
  { code: "ismailia", nameAr: "الإسماعيلية", nameEn: "Ismailia", aliases: ["Ismailiya"] },
  { code: "suez", nameAr: "السويس", nameEn: "Suez", aliases: ["As Suways"] },
  { code: "north_sinai", nameAr: "شمال سيناء", nameEn: "North Sinai", aliases: ["Shamal Sina"] },
  { code: "south_sinai", nameAr: "جنوب سيناء", nameEn: "South Sinai", aliases: ["Janub Sina"] },
  { code: "faiyum", nameAr: "الفيوم", nameEn: "Faiyum", aliases: ["Fayoum", "Fayyum"] },
  { code: "beni_suef", nameAr: "بني سويف", nameEn: "Beni Suef", aliases: ["Beni Suweif", "Banī Suwayf"] },
  { code: "minya", nameAr: "المنيا", nameEn: "Minya", aliases: ["Minia", "Al Minya"] },
  { code: "asyut", nameAr: "أسيوط", nameEn: "Asyut", aliases: ["Assiut", "Asyout"] },
  { code: "sohag", nameAr: "سوهاج", nameEn: "Sohag", aliases: ["Suhag", "Suhaj"] },
  { code: "qena", nameAr: "قنا", nameEn: "Qena", aliases: ["Qina"] },
  { code: "luxor", nameAr: "الأقصر", nameEn: "Luxor", aliases: ["Luxor Governorate"] },
  { code: "aswan", nameAr: "أسوان", nameEn: "Aswan", aliases: ["Assuan"] },
  { code: "red_sea", nameAr: "البحر الأحمر", nameEn: "Red Sea", aliases: ["Al Bahr al Ahmar"] },
  { code: "new_valley", nameAr: "الوادي الجديد", nameEn: "New Valley", aliases: ["Wadi El Gedid", "Al Wadi al Jadid"] },
  { code: "matrouh", nameAr: "مطروح", nameEn: "Matrouh", aliases: ["Matruh", "Marsa Matruh"] },
] as const;
export type EgyptGovernorateCode = (typeof EGYPT_GOVERNORATES)[number]["code"];

export const BRAND_NAME = "Otlob In";
export const ORDER_NUMBER_PREFIX = "OI";
