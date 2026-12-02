// Chat tickets for signed-in store customers. The gateway checks who the
// customer is (the app's Customer Account sign-in, or Shopify's app proxy on
// the website) and signs a short ticket with the chat secret. The chat service
// trusts only that ticket to hand out the customer's one conversation, so a
// customer never fills in the chat form and the app and website share it.
const jwt = require("jsonwebtoken");
const { chatSecretOk } = require("./liveChat");
const { shopifyGraphQL } = require("./shopifyAdmin");

const TICKET_SECONDS = 120;

/** "gid://shopify/Customer/123" or "123" → "123", else null. */
function numericCustomerId(id) {
  const m = /^(?:gid:\/\/shopify\/Customer\/)?(\d{1,20})$/.exec(String(id || ""));
  return m ? m[1] : null;
}

/** A ticket for { id, name, email, phone }, or null when the chat service isn't set up. */
function signCustomerTicket(customer) {
  const id = numericCustomerId(customer && customer.id);
  if (!id || !chatSecretOk()) return null;
  return jwt.sign(
    {
      name: String(customer.name || "").slice(0, 100),
      email: String(customer.email || "").slice(0, 255),
      phone: String(customer.phone || "").slice(0, 20),
    },
    process.env.CHAT_AGENT_SECRET,
    { algorithm: "HS256", issuer: "mediko-gateway", audience: "mediko-chat-customer", subject: `customer:${id}`, expiresIn: TICKET_SECONDS },
  );
}

/** Name, email and phone of a store customer by id (Admin API, read_customers). */
async function customerById(id) {
  const data = await shopifyGraphQL(
    `query ChatCustomer($id: ID!) {
       customer(id: $id) { id firstName lastName displayName defaultEmailAddress { emailAddress } defaultPhoneNumber { phoneNumber } }
     }`,
    { id: `gid://shopify/Customer/${id}` },
  );
  const c = data && data.customer;
  if (!c) return null;
  return {
    id: c.id,
    name: [c.firstName, c.lastName].filter(Boolean).join(" ").trim() || c.displayName || "",
    email: (c.defaultEmailAddress && c.defaultEmailAddress.emailAddress) || "",
    phone: (c.defaultPhoneNumber && c.defaultPhoneNumber.phoneNumber) || "",
  };
}

module.exports = { TICKET_SECONDS, numericCustomerId, signCustomerTicket, customerById };
