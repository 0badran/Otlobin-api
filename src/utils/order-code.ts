import crypto from "node:crypto";
import { ORDER_NUMBER_PREFIX } from "../config/constants.ts";

/**
 * Generates a short human-readable parent order code like OI-482910.
 */
export function generateOrderNumber(): string {
  const num = crypto.randomInt(100000, 999999);
  return `${ORDER_NUMBER_PREFIX}-${num}`;
}

/**
 * Formats a stop code under a parent order like OI-482910-1.
 */
export function formatStopCode(orderNumber: string, stopIndex: number): string {
  return `${orderNumber}-${stopIndex}`;
}
