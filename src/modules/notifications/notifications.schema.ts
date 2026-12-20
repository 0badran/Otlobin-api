import { z } from "zod";

export const notificationsQuery = z.object({
  /** The id of the last notification on the previous page. */
  cursor: z.coerce.number().int().positive().optional(),
  limit: z.coerce.number().int().min(1).max(50).default(20),
});

export const notificationIdParam = z.object({
  id: z.coerce.number().int().positive(),
});
