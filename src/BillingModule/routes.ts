import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { Router, Response } from "express";
import { authMiddleware, requireOrganization } from "../AuthModule/utils/authMiddleware";
import { AuthenticatedRequest } from "../AuthModule/utils/types";
import Organization from "../OrganizationModule/models/Organization";
import UserModel from "../AuthModule/models/User";
import { asyncWrapper, ConflictException, ForbiddenException, logger, sendResponseObject, ValidationException } from "../node-base/utils";

const prices = () => ({
  month: process.env.STRIPE_PRICE_MONTH || process.env.STRIPE_BUSINESS_MONTH_PRICE,
  year: process.env.STRIPE_PRICE_ANNUAL || process.env.STRIPE_BUSINESS_YEAR_PRICE,
});
const checkoutFields = { billingCheckoutAttempt: 1, billingCheckoutInterval: 1, stripeCheckoutSessionId: 1 };
const signingSecret = () => process.env.STRIPE_WEBHOOK_SECRET || process.env.STRIPE_WEBHOOK_SIGNING_SECRET;

async function stripe<T>(path: string, fields?: Record<string, string>, key?: string): Promise<T> {
  if (!process.env.STRIPE_SECRET_KEY) throw new ConflictException("Billing is not configured yet");
  const response = await fetch(`https://api.stripe.com/v1/${path}`, {
    method: fields ? "POST" : "GET",
    headers: {
      Authorization: `Bearer ${process.env.STRIPE_SECRET_KEY}`,
      ...(fields && { "Content-Type": "application/x-www-form-urlencoded" }),
      ...(key && { "Idempotency-Key": key }),
    },
    body: fields && new URLSearchParams(fields),
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) {
    const body = await response.text().catch(() => "");
    logger.error("Stripe billing request failed", { status: response.status, requestId: response.headers.get("request-id"), body });
    throw new ConflictException("Stripe could not complete the request. Try again.");
  }
  return response.json() as Promise<T>;
}

const origin = () => {
  const value = process.env.BILLING_APP_ORIGIN;
  if (!value) throw new ConflictException("Billing is not configured yet");
  return new URL(value).origin;
};

async function ownedCompany(req: AuthenticatedRequest) {
  const company = await Organization.findOne({ _id: req.auth!.organizationId, ownerUserId: req.auth!.userId, isDeleted: { $ne: true } });
  if (!company) throw new ForbiddenException("Only the company owner can manage billing");
  return company;
}

export const billingRouter = Router();
billingRouter.use(authMiddleware(), requireOrganization);
billingRouter.get("/", asyncWrapper(async (req: AuthenticatedRequest, res: Response) => {
  const company = await ownedCompany(req);
  return sendResponseObject({ res, data: {
    plan: company.billingPlan ?? "legacy",
    checkoutAvailable: Boolean(process.env.STRIPE_SECRET_KEY && signingSecret() && process.env.BILLING_APP_ORIGIN && prices().month && prices().year),
    hasSubscription: Boolean(company.stripeSubscriptionId),
  } });
}));

billingRouter.post("/free", asyncWrapper(async (req: AuthenticatedRequest, res: Response) => {
  const company = await ownedCompany(req);
  await Organization.updateOne({ _id: company.id, ownerUserId: req.auth!.userId, billingPlan: "pending" }, { $set: { billingPlan: "free" } });
  return sendResponseObject({ res, data: {} });
}));

billingRouter.post("/checkout", asyncWrapper(async (req: AuthenticatedRequest, res: Response) => {
  let company = await ownedCompany(req);
  const interval = req.body.interval;
  if (interval !== "month" && interval !== "year") throw new ValidationException("Choose monthly or annual billing");
  const price = prices()[interval as "month" | "year"];
  if (!price || !signingSecret()) throw new ConflictException("Billing is not configured yet");
  if (!/^price_[a-zA-Z0-9]+$/.test(price)) throw new ConflictException("Billing price is invalid");
  const configured = await stripe<{ active: boolean; currency: string; unit_amount: number; recurring?: { interval: string; interval_count: number } }>(`prices/${price}`);
  if (!configured.active || configured.currency !== "usd" || configured.unit_amount !== (interval === "month" ? 2900 : 29500) ||
      configured.recurring?.interval !== interval || configured.recurring?.interval_count !== 1)
    throw new ConflictException("Billing price does not match the published plan");
  const app = origin();
  if (company.stripeSubscriptionId) throw new ConflictException("Manage your existing subscription in the billing portal");
  if (company.billingCheckoutAttempt) {
    if (company.stripeCheckoutSessionId) {
      const session = await stripe<{ status: string; url?: string }>(`checkout/sessions/${company.stripeCheckoutSessionId}`);
      if (session.status === "complete") throw new ConflictException("Checkout is complete. Wait for Stripe to confirm your subscription.");
      if (session.status === "open" && company.billingCheckoutInterval === interval && session.url)
        return sendResponseObject({ res, data: { url: session.url } });
      if (session.status === "open")
        await stripe(`checkout/sessions/${company.stripeCheckoutSessionId}/expire`, {});
    }
    // No session was ever created for the stuck attempt (e.g. Stripe rejected
    // it before checkout/sessions): nothing to check or expire, just clear it.
    await Organization.updateOne(
      { _id: company.id, billingCheckoutAttempt: company.billingCheckoutAttempt },
      { $unset: checkoutFields },
    );
  }
  if (!company.stripeCustomerId) {
    const owner = await UserModel.findById(req.auth!.userId).select("email").lean();
    const customer = await stripe<{ id: string }>("customers", {
      name: company.name, ...(owner?.email && { email: owner.email }), "metadata[organizationId]": company.id,
    }, `customer-${company.id}`);
    await Organization.updateOne({ _id: company.id, stripeCustomerId: { $exists: false } }, { $set: { stripeCustomerId: customer.id } });
  }
  const updated = await Organization.findOneAndUpdate(
    { _id: company.id, ownerUserId: req.auth!.userId, stripeSubscriptionId: { $exists: false }, billingCheckoutAttempt: { $exists: false } },
    { $set: { billingCheckoutAttempt: randomUUID(), billingCheckoutInterval: interval } },
    { new: true },
  );
  company = updated ?? await ownedCompany(req);
  if (!company.billingCheckoutAttempt || !company.stripeCustomerId || company.stripeSubscriptionId)
    throw new ConflictException("Billing changed. Reload before continuing.");
  if (company.billingCheckoutInterval !== interval)
    throw new ConflictException("A checkout for the other billing interval is already open. Resume that checkout first.");
  const session = await stripe<{ id: string; url?: string }>("checkout/sessions", {
    mode: "subscription", customer: company.stripeCustomerId,
    allow_promotion_codes: "true",
    "line_items[0][price]": price, "line_items[0][quantity]": "1",
    "metadata[attempt]": company.billingCheckoutAttempt,
    "subscription_data[metadata][organizationId]": company.id,
    success_url: `${app}/billing?checkout=success`,
    cancel_url: `${app}/billing?checkout=cancelled`,
  }, `checkout-${company.billingCheckoutAttempt}`);
  await Organization.updateOne({ _id: company.id, billingCheckoutAttempt: company.billingCheckoutAttempt }, { $set: { stripeCheckoutSessionId: session.id } });
  if (!session.url) throw new ConflictException("Checkout is no longer open. Refresh the billing page.");
  return sendResponseObject({ res, data: { url: session.url } });
}));

billingRouter.post("/portal", asyncWrapper(async (req: AuthenticatedRequest, res: Response) => {
  const company = await ownedCompany(req);
  if (!company.stripeCustomerId || !company.stripeSubscriptionId) throw new ConflictException("There is no subscription to manage");
  const portal = await stripe<{ url: string }>("billing_portal/sessions", { customer: company.stripeCustomerId, return_url: `${origin()}/billing` });
  return sendResponseObject({ res, data: { url: portal.url } });
}));

type Subscription = { id: string; customer: string; status: string; items: { data: { price: { id: string } }[] } };
export const stripeWebhook = asyncWrapper(async (req: AuthenticatedRequest, res: Response) => {
  const secret = signingSecret();
  if (!secret || !Buffer.isBuffer(req.body)) return res.sendStatus(400);
  const parts = (req.get("stripe-signature") || "").split(",");
  const timestamp = parts.find(part => /^t=\d+$/.test(part))?.slice(2);
  if (!timestamp || Math.abs(Date.now() / 1000 - Number(timestamp)) > 300) return res.sendStatus(400);
  const expected = createHmac("sha256", secret).update(`${timestamp}.`).update(req.body).digest();
  if (!parts.some(part => /^v1=[a-f0-9]{64}$/.test(part) && timingSafeEqual(expected, Buffer.from(part.slice(3), "hex")))) return res.sendStatus(400);
  const event = JSON.parse(req.body.toString("utf8"));
  const object = event.data?.object;
  if (!object || !/^cus_[a-zA-Z0-9]+$/.test(object.customer)) return res.sendStatus(200);
  const company = await Organization.findOne({ stripeCustomerId: object.customer, isDeleted: { $ne: true } });
  if (!company) return res.sendStatus(200);
  const attempt = company.billingCheckoutAttempt;
  if (event.type === "checkout.session.expired" && attempt && attempt === object.metadata?.attempt) {
    await Organization.updateOne({ _id: company.id, billingCheckoutAttempt: attempt }, { $unset: checkoutFields });
  }
  const completing = event.type === "checkout.session.completed" && attempt && attempt === object.metadata?.attempt;
  const changing = ["customer.subscription.updated", "customer.subscription.deleted", "invoice.paid", "invoice.payment_failed"].includes(event.type);
  const id = event.type.startsWith("invoice.") ? object.parent?.subscription_details?.subscription ?? object.subscription : completing ? object.subscription : object.id;
  if ((completing || (changing && id === company.stripeSubscriptionId)) && /^sub_[a-zA-Z0-9]+$/.test(id)) {
    const subscription = await stripe<Subscription>(`subscriptions/${id}`);
    if (subscription.customer !== company.stripeCustomerId) return res.sendStatus(400);
    const active = ["active", "trialing"].includes(subscription.status) && subscription.items.data.some(item => Object.values(prices()).includes(item.price.id));
    const ended = ["canceled", "incomplete_expired"].includes(subscription.status);
    await Organization.updateOne(
      { _id: company.id, ...(completing ? { billingCheckoutAttempt: attempt } : { stripeSubscriptionId: id }) },
      {
        $set: { billingPlan: active ? "business" : "free", ...(!ended && { stripeSubscriptionId: id }) },
        $unset: { ...(completing && checkoutFields), ...(ended && { stripeSubscriptionId: 1 }) },
      },
    );
  }
  return res.sendStatus(200);
});
