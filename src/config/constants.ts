export const USER_ROLES = {
  CUSTOMER: "customer",
  STORE_USER: "store_user",
  DRIVER: "driver",
  SHIPPING_COMPANY: "shipping_company",
  ADMIN: "admin",
} as const;
export type UserRole = (typeof USER_ROLES)[keyof typeof USER_ROLES];

export const STORE_STAFF_ROLES = {
  OWNER: "owner",
  STAFF: "staff",
} as const;
export type StoreStaffRole = (typeof STORE_STAFF_ROLES)[keyof typeof STORE_STAFF_ROLES];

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
  AWAITING_CUSTOMER_ACTION: "awaiting_customer_action",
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
  AWAITING_STORES: "awaiting_stores",
  ACTION_REQUIRED: "action_required",
  PREPARING_ORDER: "preparing_order",
  OUT_FOR_DELIVERY: "out_for_delivery",
  DELIVERED: "delivered",
  RETURNING: "returning",
  RETURNED: "returned",
  CANCELLED: "cancelled",
} as const;
export type CustomerDisplayStatus = (typeof CUSTOMER_DISPLAY_STATUSES)[keyof typeof CUSTOMER_DISPLAY_STATUSES];

export const STOP_STATUSES = {
  AWAITING_STORE: "awaiting_store",
  ACCEPTED: "accepted",
  AWAITING_CUSTOMER_ACTION: "awaiting_customer_action",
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

export const AUTO_RESOLUTION_MODES = {
  AUTO_PROCEED: "auto_proceed",
  AUTO_CANCEL: "auto_cancel",
} as const;
export type AutoResolutionMode = (typeof AUTO_RESOLUTION_MODES)[keyof typeof AUTO_RESOLUTION_MODES];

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
} as const;
export type LedgerEntryType = (typeof LEDGER_ENTRY_TYPES)[keyof typeof LEDGER_ENTRY_TYPES];

/**
 * Ledger entry types settled by weekly_settlements: what the shipping companies owe the platform.
 * That is the platform commission plus any customer debt collected on its behalf.
 * The delivery fee is the shipping company's own revenue, so delivery_fee_accrued never settles to
 * the platform and keeps settlement_id = NULL. Driver cash custody entries (customer_collect_cash,
 * store_payout_cash, store_payout_reversed) and open receivables (customer_debt_added) likewise
 * stay unsettled.
 */
export const WEEKLY_SETTLEMENT_ENTRY_TYPES = [
  LEDGER_ENTRY_TYPES.COMMISSION_ACCRUED,
  LEDGER_ENTRY_TYPES.CUSTOMER_DEBT_SETTLED,
] as const;

export const SETTLEMENT_CLOSE_ADVISORY_LOCK_ID = 9_001_001;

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
