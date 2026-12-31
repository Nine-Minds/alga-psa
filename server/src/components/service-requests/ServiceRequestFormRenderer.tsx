'use client';

/**
 * The service-request face of the shared `FormRenderer`.
 *
 * The renderer moved to `components/forms/FormRenderer.tsx` when surveys
 * became its second consumer. This wrapper keeps the component's name, props
 * and import path, so every service-request caller and test is unchanged.
 */
import { FormRenderer, type FormRendererLabels, type FormRendererProps } from '../forms/FormRenderer';

export type ServiceRequestFormRendererLabels = FormRendererLabels;
export type ServiceRequestFormRendererProps = FormRendererProps;

export const ServiceRequestFormRenderer = FormRenderer;

export default ServiceRequestFormRenderer;
