import { desc, eq } from "drizzle-orm";
import { Router } from "express";
import { USER_ROLES } from "../../config/constants.ts";
import { db } from "../../db/index.ts";
import { orderIssues, parentOrders } from "../../db/schema/index.ts";
import { requireAuth, requireRoles } from "../../middlewares/auth.middleware.ts";
import { customerIssueView } from "../../services/customer-view.service.ts";

export const customerIssuesRouter = Router();

customerIssuesRouter.use(requireAuth, requireRoles(USER_ROLES.CUSTOMER));

/**
 * Every complaint this customer has raised, newest first, with the admin's answer and when it came.
 * Only his own: the rows are filtered by customer id, so nothing of another account's is reachable.
 */
customerIssuesRouter.get("/issues", async (req, res) => {
  const rows = await db
    .select({ issue: orderIssues, orderNumber: parentOrders.orderNumber })
    .from(orderIssues)
    .innerJoin(parentOrders, eq(orderIssues.parentOrderId, parentOrders.id))
    .where(eq(orderIssues.customerId, req.user!.id))
    .orderBy(desc(orderIssues.createdAt), desc(orderIssues.id));

  res.json({
    issues: rows.map((row) => customerIssueView(row.issue, row.orderNumber)),
  });
});
