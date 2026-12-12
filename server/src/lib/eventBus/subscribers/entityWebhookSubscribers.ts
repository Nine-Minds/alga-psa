import { createEntityWebhookSubscriber } from './entityWebhookSubscriber';
import { hydrateAssetWebhookPayload } from './webhook/hydrateAssetWebhookPayload';

/** client.* / contact.* / client_location.* / quote.* / asset.* / checkout.* webhooks. All wiring comes from webhooks/eventRegistry.ts. */
export const clientWebhookSubscriber = createEntityWebhookSubscriber('client', 'ClientWebhookSubscriber');
export const contactWebhookSubscriber = createEntityWebhookSubscriber('contact', 'ContactWebhookSubscriber');
export const clientLocationWebhookSubscriber = createEntityWebhookSubscriber(
  'client_location',
  'ClientLocationWebhookSubscriber',
);

export const quoteWebhookSubscriber = createEntityWebhookSubscriber('quote', 'QuoteWebhookSubscriber');
export const assetWebhookSubscriber = createEntityWebhookSubscriber('asset', 'AssetWebhookSubscriber', {
  hydrate: hydrateAssetWebhookPayload,
});
export const checkoutWebhookSubscriber = createEntityWebhookSubscriber('checkout', 'CheckoutWebhookSubscriber', {
  hydrate: hydrateAssetWebhookPayload,
});

export const ENTITY_WEBHOOK_SUBSCRIBERS = [
  clientWebhookSubscriber,
  contactWebhookSubscriber,
  clientLocationWebhookSubscriber,
  quoteWebhookSubscriber,
  assetWebhookSubscriber,
  checkoutWebhookSubscriber,
] as const;
