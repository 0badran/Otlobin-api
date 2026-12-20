import { Router } from "express";
import { z } from "zod";
import { requireAuth } from "../../middlewares/auth.middleware.ts";
import { validate } from "../../middlewares/validate.middleware.ts";
import { notificationIdParam, notificationsQuery } from "./notifications.schema.ts";
import {
  listNotifications,
  markAllNotificationsRead,
  markNotificationRead,
} from "./notifications.service.ts";

export const notificationsRouter = Router();

notificationsRouter.use(requireAuth);

notificationsRouter.get("/", validate({ query: notificationsQuery }), async (req, res) => {
  const { cursor, limit } = req.validatedQuery as z.infer<typeof notificationsQuery>;
  res.json(await listNotifications(req.user!.id, { cursor, limit }));
});

notificationsRouter.post("/read-all", async (req, res) => {
  res.json(await markAllNotificationsRead(req.user!.id));
});

notificationsRouter.post("/:id/read", validate({ params: notificationIdParam }), async (req, res) => {
  const notification = await markNotificationRead(req.user!.id, Number(req.params.id));
  res.json({ notification });
});
