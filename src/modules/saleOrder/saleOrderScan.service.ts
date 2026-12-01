import Anthropic from "@anthropic-ai/sdk";
import { ServiceError } from "../shared/serviceError";

// ============================================================
// Reads a photo of a purchase order / handwritten order / invoice and returns
// the fields the mobile "New Sales Order" form needs, so the employee only has
// to review them. Nothing is stored — the image is sent to Claude and dropped.
// Requires ANTHROPIC_API_KEY in the environment.
// ============================================================

const MODEL = "claude-opus-5-5";

export type ScannedOrder = {
  referenceNumber: string;
  date: string; // YYYY-MM-DD or ""
  customerName: string;
  customerAddress: string;
  customerPhone: string;
  billToName: string;
  billToAddress: string;
  billToState: string;
  billToPincode: string;
  billToGst: string;
  shipToName: string;
  shipToAddress: string;
  shipToState: string;
  shipToPincode: string;
  overallDiscount: number;
  notes: string;
  items: Array<{
    itemName: string;
    hsnCode: string;
    quantity: number;
    rate: number;
    gst: number; // percent, 0 when not shown
    discount: number; // percent, 0 when not shown
  }>;
};

const str = { type: "string" } as const;
const num = { type: "number" } as const;

const SCHEMA = {
  type: "object",
  additionalProperties: false,
  properties: {
    referenceNumber: str,
    date: str,
    customerName: str,
    customerAddress: str,
    customerPhone: str,
    billToName: str,
    billToAddress: str,
    billToState: str,
    billToPincode: str,
    billToGst: str,
    shipToName: str,
    shipToAddress: str,
    shipToState: str,
    shipToPincode: str,
    overallDiscount: num,
    notes: str,
    items: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        properties: { itemName: str, hsnCode: str, quantity: num, rate: num, gst: num, discount: num },
        required: ["itemName", "hsnCode", "quantity", "rate", "gst", "discount"],
      },
    },
  },
  required: [
    "referenceNumber", "date", "customerName", "customerAddress", "customerPhone",
    "billToName", "billToAddress", "billToState", "billToPincode", "billToGst",
    "shipToName", "shipToAddress", "shipToState", "shipToPincode",
    "overallDiscount", "notes", "items",
  ],
};

const PROMPT = `This image is a sales order, purchase order, quotation, invoice or a handwritten order list that a salesperson photographed. Extract it so it can pre-fill a new sales order in an Indian GST billing app.

Rules:
- Copy only what is visible. Use "" for any text field and 0 for any number that is not on the document; never invent values.
- The customer/buyer is the party being sold to, not the company that issued the document letterhead. If only one buyer address is shown, use it for both bill-to and ship-to.
- billToState / shipToState: the full Indian state name (e.g. "Maharashtra"), inferred from the GSTIN's first two digits or the address when not written.
- date: format YYYY-MM-DD.
- items: one entry per line item. rate is the unit price before tax; gst and discount are percentages. If only a line total is shown, rate = total / quantity. Quantity defaults to 1 if not shown.
- overallDiscount: a flat amount applied to the whole order, not per item.
- referenceNumber: the PO / order / reference number, if any.`;

const ALLOWED_TYPES = ["image/jpeg", "image/png", "image/webp", "image/gif"] as const;
type ImageType = (typeof ALLOWED_TYPES)[number];

let client: Anthropic | null = null;
const getClient = () => (client ??= new Anthropic());

export const scanSaleOrderImage = async (buffer: Buffer, mimeType: string): Promise<ScannedOrder> => {
  const media = (mimeType === "image/jpg" ? "image/jpeg" : mimeType) as ImageType;
  if (!ALLOWED_TYPES.includes(media)) {
    throw new ServiceError("Upload a JPG, PNG or WEBP photo of the order.");
  }

  let response: Anthropic.Message;
  try {
    response = await getClient().messages.create({
      model: MODEL,
      max_tokens: 16000,
      output_config: { effort: "low", format: { type: "json_schema", schema: SCHEMA } },
      messages: [
        {
          role: "user",
          content: [
            { type: "image", source: { type: "base64", media_type: media, data: buffer.toString("base64") } },
            { type: "text", text: PROMPT },
          ],
        },
      ],
    });
  } catch (error) {
    if (error instanceof Anthropic.AuthenticationError) {
      console.error("[saleOrderScan] Anthropic auth failed — check ANTHROPIC_API_KEY");
      throw new ServiceError("Photo scanning is not configured. Please contact your admin.");
    }
    if (error instanceof Anthropic.RateLimitError) {
      throw new ServiceError("Too many scans right now. Please try again in a minute.");
    }
    if (error instanceof Anthropic.APIError) {
      console.error("[saleOrderScan] Anthropic API error", error.status, error.message);
      throw new ServiceError("Could not read the photo. Please try again.");
    }
    throw error;
  }

  if (response.stop_reason === "refusal") {
    throw new ServiceError("This photo could not be processed. Try a different photo.");
  }
  if (response.stop_reason === "max_tokens") {
    throw new ServiceError("The order is too long to read in one photo. Try photographing fewer items at a time.");
  }

  const text = response.content.find((b): b is Anthropic.TextBlock => b.type === "text")?.text;
  if (!text) throw new ServiceError("Could not read the photo. Please try again.");

  const parsed = JSON.parse(text) as ScannedOrder;
  if (!parsed.items.length && !parsed.customerName && !parsed.billToName) {
    throw new ServiceError("No order details found in this photo. Make sure the order is clearly visible.");
  }
  return parsed;
};
