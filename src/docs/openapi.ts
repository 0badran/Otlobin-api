import {
  OpenApiGeneratorV3,
  OpenAPIRegistry,
  extendZodWithOpenApi,
} from "@asteasolutions/zod-to-openapi";
import { z } from "zod";
import { BRAND_NAME } from "../config/constants.ts";
import {
  approveStoreJoinRequestBody,
  areaBody,
  banCustomerBody,
  bannerPatchBody,
  categoryBody,
  codBlockBody,
  createStoreBody,
  importMasterBody,
  masterProductBody,
  productCommissionBody,
  productFeaturedBody,
  promoteMasterBody,
  reassignDriverBody,
  rejectClaimBody,
  rejectStoreJoinRequestBody,
  settingsPatchBody,
  updateIssueBody,
  updateStoreAdminBody,
  zoneBody,
} from "../modules/admin/admin.schema.ts";
import {
  appleLoginBody,
  customerLoginBody,
  customerRegisterBody,
  deviceTokenBody,
  googleLoginBody,
  logoutAllBody,
  refreshBody,
  sendOtpBody,
  staffLoginBody,
  verifyOtpBody,
} from "../modules/auth/auth.schema.ts";
import { addCartItemBody, updateCartItemBody } from "../modules/cart/cart.schema.ts";
import {
  companyPasswordBody,
  submitCommissionClaimBody,
} from "../modules/shipping-company/shipping-company.schema.ts";
import { addressBody, addressPatchBody, closeAccountBody } from "../modules/customer/customer.schema.ts";
import {
  driverLocationBody,
  driverPasswordBody,
  failDeliveryBody,
} from "../modules/driver/driver.schema.ts";
import { checkoutBody, rateOrderBody } from "../modules/orders/orders.schema.ts";
import {
  acceptStopBody,
  createProductBody,
  otpBody,
  reasonBody,
  shortageBody,
  statusBody,
  storeJoinRequestBody,
  storePasswordBody,
  subCategoryBody,
  updateProductBody,
  updateSubCategoryBody,
  updateVariantBody,
  workingHoursBody,
} from "../modules/store/store.schema.ts";

extendZodWithOpenApi(z);

type HttpMethod = "get" | "post" | "put" | "patch" | "delete";

export function buildOpenApiSpec() {
  const registry = new OpenAPIRegistry();

  registry.registerComponent("securitySchemes", "BearerAuth", {
    type: "http",
    scheme: "bearer",
    bearerFormat: "JWT",
  });

  const okResponse = {
    200: {
      description: "Success",
      content: { "application/json": { schema: z.record(z.string(), z.any()) } },
    },
  };

  function addEndpoint(
    method: HttpMethod,
    path: string,
    tag: string,
    summary: string,
    secured = true,
    bodySchema?: z.ZodTypeAny,
  ) {
    registry.registerPath({
      method,
      path,
      tags: [tag],
      summary,
      ...(secured ? { security: [{ BearerAuth: [] }] } : {}),
      ...(bodySchema
        ? {
            request: {
              body: {
                content: { "application/json": { schema: bodySchema } },
              },
            },
          }
        : {}),
      responses: okResponse,
    });
  }

  // System
  addEndpoint("get", "/health", "System", "Health check", false);

  // Auth
  addEndpoint("post", "/api/v1/auth/customer/send-otp", "Auth", "Send customer 6-digit OTP to email (customer only — sign-up verification or OTP login)", false, sendOtpBody);
  addEndpoint("post", "/api/v1/auth/customer/verify-otp", "Auth", "Verify customer email OTP: logs in existing customer or returns registrationToken for new email", false, verifyOtpBody);
  addEndpoint("post", "/api/v1/auth/customer/register", "Auth", "Complete new customer registration (name, email, password) using registrationToken from verify-otp", false, customerRegisterBody);
  addEndpoint("post", "/api/v1/auth/customer/login", "Auth", "Customer login with email and password (customer only)", false, customerLoginBody);
  addEndpoint("post", "/api/v1/auth/customer/google", "Auth", "Sign in or register customer with Google ID token", false, googleLoginBody);
  addEndpoint("post", "/api/v1/auth/customer/apple", "Auth", "Sign in or register customer with Apple identity token (shown on Apple devices by frontend)", false, appleLoginBody);
  addEndpoint("post", "/api/v1/auth/staff/login", "Auth", "Staff login (store, driver, shipping manager, admin)", false, staffLoginBody);
  addEndpoint("post", "/api/v1/auth/refresh", "Auth", "Refresh access token", false, refreshBody);
  addEndpoint("post", "/api/v1/auth/logout", "Auth", "Log out from the current session only", true);
  addEndpoint("post", "/api/v1/auth/logout-all", "Auth", "Log out from all other devices using password (store & shipping company only)", true, logoutAllBody);
  addEndpoint("post", "/api/v1/auth/device-tokens", "Auth", "Register FCM device token", true, deviceTokenBody);
  addEndpoint("delete", "/api/v1/auth/device-tokens", "Auth", "Deactivate FCM device token", true);

  // Notifications
  addEndpoint("get", "/api/v1/notifications", "Notifications", "List the caller's notifications, newest first, cursor paginated", true);
  addEndpoint("post", "/api/v1/notifications/{id}/read", "Notifications", "Mark one of the caller's notifications as read", true);
  addEndpoint("post", "/api/v1/notifications/read-all", "Notifications", "Mark every unread notification of the caller as read", true);

  // Customer
  addEndpoint("get", "/api/v1/customer/delivery-areas", "Customer", "List Nabroh & village areas", false);
  addEndpoint("get", "/api/v1/customer/addresses", "Customer", "List customer addresses", true);
  addEndpoint("post", "/api/v1/customer/addresses", "Customer", "Create customer address (returns 400 LOCATION_OUT_OF_SUPPORT when coordinates are outside supported service regions)", true, addressBody);
  addEndpoint("patch", "/api/v1/customer/addresses/{id}", "Customer", "Update customer address (returns 400 LOCATION_OUT_OF_SUPPORT when updated coordinates are outside supported service regions)", true, addressPatchBody);
  addEndpoint("delete", "/api/v1/customer/addresses/{id}", "Customer", "Delete customer address", true);
  addEndpoint("get", "/api/v1/customer/banners", "Customer", "List active image-only home banners ordered by sortOrder", false);
  addEndpoint("get", "/api/v1/customer/categories", "Customer", "List active dynamic categories", false);
  addEndpoint("get", "/api/v1/customer/home", "Customer", "Unified public home feed: banners, categories, nearby stores (actual road distance), featured products, header delivery time & serviceCoverage when coords are supplied", false);
  addEndpoint("get", "/api/v1/customer/app-settings", "Customer", "Public support contacts, terms link, minimum order and header delivery time settings (supports optional lat/lng for nearest shipping company ETA)", false);
  addEndpoint("get", "/api/v1/customer/stores", "Customer", "Browse approved stores (supports optional lat/lng sorting by actual road distance)", false);
  addEndpoint("get", "/api/v1/customer/stores/{id}/products", "Customer", "List store products & variants (supports optional lat/lng for actual road distance)", false);
  addEndpoint("get", "/api/v1/customer/products/featured", "Customer", "List admin-curated featured products with image, variantLabel & featuredLabel", false);
  addEndpoint("get", "/api/v1/customer/products/search", "Customer", "Search products by name across stores", false);
  addEndpoint("get", "/api/v1/customer/products/{id}", "Customer", "One product: images, variants at their final prices, availability and its store", false);
  addEndpoint("get", "/api/v1/customer/stores/{id}", "Customer", "One store: phone, address, working hours, open state, optional road distance (lat/lng) and delivery estimate", false);
  addEndpoint("get", "/api/v1/customer/issues", "Customer", "Every complaint this customer raised, newest first, with the admin's answer", true);
  addEndpoint("get", "/api/v1/customer/me", "Customer", "The customer's own profile, with his order count and outstanding debt", true);
  addEndpoint("patch", "/api/v1/customer/me", "Customer", "Change the customer's name", true);
  addEndpoint("post", "/api/v1/customer/me/email/request", "Customer", "Send a verification code to a new email address", true);
  addEndpoint("post", "/api/v1/customer/me/email/verify", "Customer", "Verify the code and move the account to the new email address", true);
  addEndpoint("delete", "/api/v1/customer/me", "Customer", "Close the account (requires password confirmation when account has a password): deactivated, sessions revoked, login refused", true, closeAccountBody);

  // Cart
  addEndpoint("get", "/api/v1/cart", "Cart", "Preview multi-stop cart (up to 4 stores) with delivery fees & debt", true);
  addEndpoint("post", "/api/v1/cart/items", "Cart", "Add item to cart", true, addCartItemBody);
  addEndpoint("patch", "/api/v1/cart/items/{itemId}", "Cart", "Update cart item quantity", true, updateCartItemBody);
  addEndpoint("delete", "/api/v1/cart/items/{itemId}", "Cart", "Remove cart item", true);
  addEndpoint("delete", "/api/v1/cart", "Cart", "Clear cart", true);

  // Orders
  addEndpoint("post", "/api/v1/orders/checkout", "Orders", "Place COD multi-stop order and notify stores", true, checkoutBody);
  addEndpoint("get", "/api/v1/orders", "Orders", "List customer orders, newest first, paged by cursor, optionally filtered by active, completed, or cancelled", true);
  addEndpoint("get", "/api/v1/orders/{id}", "Orders", "Get customer order details with stops and items", true);
  addEndpoint("get", "/api/v1/orders/{id}/tracking", "Orders", "Track an order: display status, timeline, live road distance & ETA range (stores range while preparing, driver-to-customer after assignment), and driver phone for direct call only (hidden once ended)", true);
  addEndpoint("post", "/api/v1/orders/{id}/cancel", "Orders", "Cancel whole order (allowed only while awaiting store confirmation, before any store accepts)", true);
  addEndpoint("post", "/api/v1/orders/{id}/confirm-receipt", "Orders", "Customer confirms the delivered order reached him", true);
  addEndpoint("post", "/api/v1/orders/{id}/reorder", "Orders", "Put a past order's items back in the cart, reporting what was added and what was skipped and why", true);
  addEndpoint("post", "/api/v1/orders/{id}/rate", "Orders", "Rate store(s) and driver after delivery", true, rateOrderBody);
  addEndpoint("post", "/api/v1/orders/{id}/issues", "Orders", "Report missing/damaged/expired item with photo", true);
  addEndpoint("get", "/api/v1/orders/{id}/issues", "Orders", "The complaints on one order, with the admin's answer", true);

  // Store
  addEndpoint("post", "/api/v1/store/join-requests", "Store", "Submit a public store join request (email, addressText, ownerName, ownerPassword optional)", false, storeJoinRequestBody);
  addEndpoint("get", "/api/v1/store/me", "Store", "Get store profile, live open status & hasDefaultPassword", true);
  addEndpoint("patch", "/api/v1/store/me/password", "Store", "Change store owner password (does not revoke other sessions; use POST /api/v1/auth/logout-all explicitly)", true, storePasswordBody);
  addEndpoint("patch", "/api/v1/store/status", "Store", "Toggle manual open/closed override", true, statusBody);
  addEndpoint("put", "/api/v1/store/working-hours", "Store", "Configure weekly working hours (Africa/Cairo)", true, workingHoursBody);
  addEndpoint("get", "/api/v1/store/sub-categories", "Store", "List store sub-categories", true);
  addEndpoint("post", "/api/v1/store/sub-categories", "Store", "Create store sub-category", true, subCategoryBody);
  addEndpoint("patch", "/api/v1/store/sub-categories/{id}", "Store", "Update store sub-category (name, sortOrder, isActive)", true, updateSubCategoryBody);
  addEndpoint("delete", "/api/v1/store/sub-categories/{id}", "Store", "Delete store sub-category (unlinks products via set null)", true);
  addEndpoint("get", "/api/v1/store/catalog/barcode/{barcode}", "Store", "Lookup barcode across store -> master catalog -> Open Food Facts", true);
  addEndpoint("get", "/api/v1/store/catalog/master", "Store", "Search approved master catalog", true);
  addEndpoint("get", "/api/v1/store/products", "Store", "List store products", true);
  addEndpoint("post", "/api/v1/store/products", "Store", "Create store product (master-linked or custom)", true, createProductBody);
  addEndpoint("post", "/api/v1/store/products/{id}/images", "Store", "Upload compressed WebP product images (max 5MB)", true);
  addEndpoint("patch", "/api/v1/store/products/{id}", "Store", "Update store product", true, updateProductBody);
  addEndpoint("patch", "/api/v1/store/products/{id}/availability", "Store", "Toggle product isAvailable flag", true);
  addEndpoint("patch", "/api/v1/store/variants/{id}", "Store", "Update product variant price/discount/availability", true, updateVariantBody);
  addEndpoint("delete", "/api/v1/store/products/{id}", "Store", "Soft archive product", true);
  addEndpoint("get", "/api/v1/store/stops", "Store", "Store order board + driver status", true);
  addEndpoint("get", "/api/v1/store/stops/{stopId}", "Store", "One stop as the store opens it; the first look is stamped and silences the one-minute reminder", true);
  addEndpoint("post", "/api/v1/store/stops/{stopId}/accept", "Store", "Answer a stop: accept in full, or accept with the listed items unavailable; half the stop's value or more turns it into a rejection", true, acceptStopBody);
  addEndpoint("post", "/api/v1/store/stops/{stopId}/report-shortage", "Store", "Report a shortage after accepting, item by item, with any substitute offered", true, shortageBody);
  addEndpoint("post", "/api/v1/store/stops/{stopId}/reject", "Store", "Reject stop", true, reasonBody);
  addEndpoint("post", "/api/v1/store/stops/{stopId}/emergency-cancel", "Store", "Emergency cancel accepted stop", true, reasonBody);
  addEndpoint("post", "/api/v1/store/stops/{stopId}/verify-pickup", "Store", "Verify 4-digit pickup OTP & lock customer cancel", true, otpBody);
  addEndpoint("post", "/api/v1/store/stops/{stopId}/verify-return", "Store", "Verify 4-digit return OTP & record store cash refund", true, otpBody);
  addEndpoint("get", "/api/v1/store/returns", "Store", "List store returning and returned stops", true);
  addEndpoint("get", "/api/v1/store/stats", "Store", "Store revenue, orders & rating stats", true);

  // Driver
  addEndpoint("post", "/api/v1/driver/location", "Driver", "Update live driver GPS coordinates and broadcast real-time road distance & ETA range to active order rooms", true, driverLocationBody);
  addEndpoint("get", "/api/v1/driver/orders/active", "Driver", "The orders the company assigned to this driver, with the customer hidden until pickup is complete", true);
  addEndpoint("post", "/api/v1/driver/stops/{stopId}/arrive", "Driver", "Confirm arrival (200m soft geofence) & reveal 4-digit pickup OTP", true, driverLocationBody);
  addEndpoint("post", "/api/v1/driver/orders/{parentOrderId}/deliver", "Driver", "Complete COD delivery & settle debt", true);
  addEndpoint("post", "/api/v1/driver/orders/{parentOrderId}/fail-delivery", "Driver", "Fail delivery, issue Return OTPs, add debt & 2nd-strike auto-ban", true, failDeliveryBody);
  addEndpoint("get", "/api/v1/driver/profile", "Driver", "Driver profile with photo, birthdate and derived age", true);
  addEndpoint("patch", "/api/v1/driver/profile", "Driver", "Update optional profile fields (birthdate)", true);
  addEndpoint("post", "/api/v1/driver/profile/photo", "Driver", "Upload the driver profile photo", true);
  addEndpoint("patch", "/api/v1/driver/password", "Driver", "Change the account password (does not revoke the active session)", true, driverPasswordBody);

  // Shipping company
  addEndpoint("get", "/api/v1/shipping-company/me", "Shipping company", "Company profile and driver counts", true);
  addEndpoint("patch", "/api/v1/shipping-company/me/address", "Shipping company", "Set or clear the company address", true);
  addEndpoint("patch", "/api/v1/shipping-company/me/password", "Shipping company", "Change the company's own password (does not revoke other sessions; use POST /api/v1/auth/logout-all explicitly)", true, companyPasswordBody);
  addEndpoint("get", "/api/v1/shipping-company/drivers", "Shipping company", "List the company's drivers", true);
  addEndpoint("post", "/api/v1/shipping-company/drivers", "Shipping company", "Add a driver to the company", true);
  addEndpoint("get", "/api/v1/shipping-company/drivers/{id}", "Shipping company", "One driver: full data, delivered and returned counts", true);
  addEndpoint("patch", "/api/v1/shipping-company/drivers/{id}", "Shipping company", "Update a driver's active state, availability or vehicle type", true);
  addEndpoint("get", "/api/v1/shipping-company/orders/available", "Shipping company", "Ready orders no company has claimed yet", true);
  addEndpoint("get", "/api/v1/shipping-company/orders", "Shipping company", "The company's own orders", true);
  addEndpoint("get", "/api/v1/shipping-company/orders/{id}", "Shipping company", "Order detail with stops and store contacts", true);
  addEndpoint("post", "/api/v1/shipping-company/orders/{id}/assign-driver", "Shipping company", "Assign one of the company's drivers to a ready order", true);
  addEndpoint("patch", "/api/v1/shipping-company/orders/{id}/reassign-driver", "Shipping company", "Swap the driver on the company's own order before any pickup", true);
  addEndpoint("post", "/api/v1/shipping-company/orders/{id}/confirm-collection", "Shipping company", "Record that the company received a delivered order's money", true);
  addEndpoint("get", "/api/v1/shipping-company/commission", "Shipping company", "Commission owed to the app, by week, with the claim waiting for review", true);
  addEndpoint("post", "/api/v1/shipping-company/commission/claims", "Shipping company", "Claim the whole outstanding commission as paid", true, submitCommissionClaimBody);
  addEndpoint("get", "/api/v1/shipping-company/commission/claims", "Shipping company", "The company's commission claims", true);
  addEndpoint("get", "/api/v1/shipping-company/stats", "Shipping company", "Sales, returns and commission owed to the app", true);
  addEndpoint("get", "/api/v1/geo/check", "Geo", "Public check whether coordinates fall inside a supported delivery region", false);
  addEndpoint("get", "/api/v1/geo/reverse", "Geo", "Reverse geocode coordinates into city, address and service coverage status", false);

  // Admin & Shipping Manager
  addEndpoint("get", "/api/v1/admin/settings", "Admin", "Get platform settings & feature flags", true);
  addEndpoint("patch", "/api/v1/admin/settings", "Admin", "Update platform settings", true, settingsPatchBody);
  addEndpoint("get", "/api/v1/admin/categories", "Admin", "List all categories", true);
  addEndpoint("post", "/api/v1/admin/categories", "Admin", "Create new category", true, categoryBody);
  addEndpoint("patch", "/api/v1/admin/categories/{id}", "Admin", "Update category", true, categoryBody.partial());
  addEndpoint("get", "/api/v1/admin/banners", "Admin", "List all banners", true);
  addEndpoint("post", "/api/v1/admin/banners", "Admin", "Upload a new image-only banner (compressed WebP, max 5MB)", true);
  addEndpoint("patch", "/api/v1/admin/banners/{id}", "Admin", "Update banner sortOrder or active flag", true, bannerPatchBody);
  addEndpoint("post", "/api/v1/admin/banners/{id}/image", "Admin", "Replace banner image and delete the old file", true);
  addEndpoint("delete", "/api/v1/admin/banners/{id}", "Admin", "Delete banner and its stored image file", true);
  addEndpoint("get", "/api/v1/admin/delivery-zones", "Admin", "List delivery zones & village areas", true);
  addEndpoint("post", "/api/v1/admin/delivery-zones", "Admin", "Create delivery zone group", true, zoneBody);
  addEndpoint("patch", "/api/v1/admin/delivery-zones/{id}", "Admin", "Update delivery zone group fee", true, zoneBody.partial());
  addEndpoint("post", "/api/v1/admin/delivery-areas", "Admin", "Create village/city area", true, areaBody);
  addEndpoint("patch", "/api/v1/admin/delivery-areas/{id}", "Admin", "Update village/city area", true, areaBody.partial());
  addEndpoint("get", "/api/v1/admin/master-products", "Admin", "List master catalog products & drafts", true);
  addEndpoint("post", "/api/v1/admin/master-products", "Admin", "Create approved master product", true, masterProductBody);
  addEndpoint("post", "/api/v1/admin/master-products/{id}/approve", "Admin", "Approve Open Food Facts draft", true);
  addEndpoint("post", "/api/v1/admin/master-products/import", "Admin", "Bulk import master catalog items", true, importMasterBody);
  addEndpoint("post", "/api/v1/admin/products/{id}/promote-to-master", "Admin", "Promote custom store product to master catalog", true, promoteMasterBody);
  addEndpoint("get", "/api/v1/admin/products/featured", "Admin", "List currently featured products", true);
  addEndpoint("patch", "/api/v1/admin/products/{id}/featured", "Admin", "Toggle featured status, sortOrder or featuredLabel on a product", true, productFeaturedBody);
  addEndpoint("post", "/api/v1/admin/stores", "Admin", "Create store & owner user (email, addressText, ownerName, ownerPassword optional)", true, createStoreBody);
  addEndpoint("get", "/api/v1/admin/store-join-requests", "Admin", "List store join requests (optional status filter)", true);
  addEndpoint("post", "/api/v1/admin/store-join-requests/{id}/approve", "Admin", "Approve store join request, create store/owner & send best-effort email if present", true, approveStoreJoinRequestBody);
  addEndpoint("post", "/api/v1/admin/store-join-requests/{id}/reject", "Admin", "Reject store join request with reason & send best-effort email if present", true, rejectStoreJoinRequestBody);
  addEndpoint("post", "/api/v1/admin/stores/{id}/reset-password", "Admin", "Reset store owner password to default (phone number) without revoking active sessions", true);
  addEndpoint("post", "/api/v1/admin/shipping-companies/{id}/reset-password", "Admin", "Reset shipping company password to default (phone number) without revoking active sessions", true);
  addEndpoint("post", "/api/v1/admin/drivers/{id}/reset-password", "Admin", "Reset driver password to default (phone number) without revoking active sessions", true);
  addEndpoint("patch", "/api/v1/admin/stores/{id}", "Admin", "Approve store, update email or set commission override", true, updateStoreAdminBody);
  addEndpoint("post", "/api/v1/admin/stores/{id}/cover", "Admin", "Upload or replace store cover background image (compressed WebP, max 5MB)", true);
  addEndpoint("delete", "/api/v1/admin/stores/{id}/cover", "Admin", "Remove store cover background image and delete the stored file", true);
  addEndpoint("patch", "/api/v1/admin/products/{id}/commission", "Admin", "Set product commission override", true, productCommissionBody);
  addEndpoint("post", "/api/v1/admin/orders/{id}/reassign-driver", "Admin", "Reassign driver & revoke old pickup OTPs", true, reassignDriverBody);
  addEndpoint("get", "/api/v1/admin/commission/claims", "Admin", "Shipping company commission claims awaiting review", true);
  addEndpoint("get", "/api/v1/admin/commission/claims/{id}", "Admin", "One claim with the ledger rows it covers", true);
  addEndpoint("patch", "/api/v1/admin/commission/claims/{id}/accept", "Admin", "Accept a claim: the money arrived, the rows settle", true);
  addEndpoint("patch", "/api/v1/admin/commission/claims/{id}/reject", "Admin", "Reject a claim with a reason; the amount stays outstanding", true, rejectClaimBody);
  addEndpoint("get", "/api/v1/admin/stores/reliability", "Admin", "Per store over a window: stops received, refused or timed out, accepted-then-short, and the ratio, worst first", true);
  addEndpoint("get", "/api/v1/admin/commission/overview", "Admin", "Per company: outstanding commission, its age, pending claims, accepted total", true);
  addEndpoint("get", "/api/v1/admin/issues", "Admin", "List customer order issues", true);
  addEndpoint("get", "/api/v1/admin/returns", "Admin", "List returning and returned stops with filters", true);
  addEndpoint("post", "/api/v1/admin/shipping-companies", "Admin", "Create a shipping company account", true);
  addEndpoint("get", "/api/v1/admin/shipping-companies", "Admin", "List shipping companies with driver counts", true);
  addEndpoint("get", "/api/v1/admin/orders", "Admin", "Every order with status, company, driver, area and amounts", true);
  addEndpoint("patch", "/api/v1/admin/issues/{id}", "Admin", "Update/resolve customer order issue", true, updateIssueBody);
  addEndpoint("patch", "/api/v1/admin/customers/{id}/ban", "Admin", "Ban/unban customer & revoke sessions", true, banCustomerBody);
  addEndpoint("patch", "/api/v1/admin/customers/{id}/cod-block", "Admin", "Toggle customer COD block", true, codBlockBody);

  const generator = new OpenApiGeneratorV3(registry.definitions);
  return generator.generateDocument({
    openapi: "3.0.3",
    info: {
      title: `${BRAND_NAME} API`,
      version: "1.0.0",
      description: "Multi-stop grocery & local delivery platform API for Nabroh & surrounding villages.",
    },
  });
}
