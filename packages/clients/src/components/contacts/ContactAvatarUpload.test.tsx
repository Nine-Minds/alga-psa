/**
 * @vitest-environment jsdom
 */
import '@testing-library/jest-dom/vitest';
import React from 'react';
import { render } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import ContactAvatarUpload from './ContactAvatarUpload';

const hoisted = vi.hoisted(() => ({
  entityImageUploadProps: vi.fn(),
}));

vi.mock('@alga-psa/ui/components/EntityImageUpload', () => ({
  default: (props: any) => {
    hoisted.entityImageUploadProps(props);
    return <div data-testid="entity-image-upload" />;
  },
}));

vi.mock('../../actions/contactAvatarActions', () => ({
  uploadContactAvatar: vi.fn(),
  deleteContactAvatar: vi.fn(),
}));

describe('ContactAvatarUpload', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('defaults canModify to true and size to md', () => {
    render(
      <ContactAvatarUpload
        contactId="contact-1"
        contactName="Ada Lovelace"
        currentAvatarUrl="https://cdn.example.com/ada.png"
      />,
    );

    expect(hoisted.entityImageUploadProps).toHaveBeenCalledWith(
      expect.objectContaining({
        entityType: 'contact',
        entityId: 'contact-1',
        entityName: 'Ada Lovelace',
        imageUrl: 'https://cdn.example.com/ada.png',
        canModify: true,
        size: 'md',
        className: undefined,
      }),
    );
  });

  it('forwards explicit canModify, size, className, and onAvatarUpdated to EntityImageUpload', () => {
    const onAvatarUpdated = vi.fn();

    render(
      <ContactAvatarUpload
        contactId="contact-2"
        contactName="Grace Hopper"
        currentAvatarUrl={null}
        canModify={false}
        size="lg"
        className="shrink-0"
        onAvatarUpdated={onAvatarUpdated}
      />,
    );

    expect(hoisted.entityImageUploadProps).toHaveBeenCalledWith(
      expect.objectContaining({
        entityType: 'contact',
        entityId: 'contact-2',
        entityName: 'Grace Hopper',
        imageUrl: null,
        canModify: false,
        size: 'lg',
        className: 'shrink-0',
        onImageChange: onAvatarUpdated,
      }),
    );
  });
});
