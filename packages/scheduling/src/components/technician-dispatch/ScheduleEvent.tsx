import React, { useState, useRef, useEffect } from 'react';
import { Trash, ExternalLink, MoreVertical } from 'lucide-react';
import { IScheduleEntry, DeletionValidationResult } from '@alga-psa/types';
import { getEventColors, hoverInkClassForFill, inkClassForFill } from './utils';
import { ENTRY_OWNED_WORK_ITEM_TYPES } from '../../lib/entryOwnedWorkItems';
import { useSurfaceIsLight } from '@alga-psa/ui/hooks/useSurfaceIsLight';
import { DeleteEntityDialog } from '@alga-psa/ui';
import { Button } from '@alga-psa/ui/components/Button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger
} from '@alga-psa/ui/components/DropdownMenu';
import { useIsCompactEvent } from '@alga-psa/ui/hooks';
import { preCheckDeletion } from '@alga-psa/auth/lib/preCheckDeletion';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';

interface ScheduleEventProps {
  event: Omit<IScheduleEntry, 'tenant'>;
  position: { left: string; width: string };
  isDragging: boolean;
  isHovered: boolean;
  isResizing: boolean;
  onMouseDown: (e: React.MouseEvent) => void;
  onMouseEnter: () => void;
  onMouseLeave: () => void;
  onDelete: () => Promise<DeletionValidationResult & { success: boolean; deleted?: boolean; error?: string; isPrivateError?: boolean }>;
  onResizeStart: (e: React.MouseEvent, direction: 'left' | 'right') => void;
  onClick: () => void;
}

const ScheduleEvent: React.FC<ScheduleEventProps> = ({
  event,
  position,
  isDragging,
  isHovered,
  onMouseDown,
  onMouseEnter,
  onMouseLeave,
  onDelete,
  onResizeStart,
  isResizing,
  onClick,
}) => {
  const { t } = useTranslation('msp/dispatch');
  const [isDeleteDialogOpen, setIsDeleteDialogOpen] = useState(false);
  const [deleteValidation, setDeleteValidation] = useState<DeletionValidationResult | null>(null);
  const [isDeleteValidating, setIsDeleteValidating] = useState(false);
  const [isDeleteProcessing, setIsDeleteProcessing] = useState(false);
  const [isNarrow, setIsNarrow] = useState(false);
  const [isRecentlyResized, setIsRecentlyResized] = useState(false);
  const [isDropdownOpen, setIsDropdownOpen] = useState(false);
  const dropdownClosedRecentlyRef = useRef(false);
  const eventRef = useRef<HTMLDivElement>(null);
  const isPrimary = true;
  const isComparison = false;
  const { bg, hover, text, fill, hoverFill } = getEventColors(event.work_item_type, isPrimary, isComparison);

  // Ink follows the fill the chip is painted with, base and hover alike, so it
  // stays readable in every theme pair instead of tracking the mode.
  const fillIsLight = useSurfaceIsLight(eventRef, fill ?? undefined);
  const hoverFillIsLight = useSurfaceIsLight(eventRef, hoverFill ?? undefined);
  const ink = fill
    ? `${inkClassForFill(fillIsLight)} ${hoverInkClassForFill(hoverFillIsLight)}`
    : text;

  // Use the compact event hook for duration-based styling
  // Lock the compact state during resize to prevent layout shifts
  const { isCompact, compactClasses } = useIsCompactEvent(event, eventRef, { isLocked: isResizing });
  
  useEffect(() => {
    if (!isResizing && isRecentlyResized) {
      const timer = setTimeout(() => {
        setIsRecentlyResized(false);
      }, 300);
      
      return () => clearTimeout(timer);
    } else if (isResizing) {
      setIsRecentlyResized(true);
    }
  }, [isResizing]);
  
  useEffect(() => {
    const checkWidth = () => {
      if (eventRef.current) {
        setIsNarrow(eventRef.current.offsetWidth < 80);
      }
    };
    
    checkWidth();
    
    const resizeObserver = new ResizeObserver(checkWidth);
    if (eventRef.current) {
      resizeObserver.observe(eventRef.current);
    }
    
    return () => {
      if (eventRef.current) {
        resizeObserver.unobserve(eventRef.current);
      }
      resizeObserver.disconnect();
    };
  }, [position.width]);

  const handleDeleteClick = (e: React.MouseEvent) => {
    e.stopPropagation();
    setDeleteValidation(null);
    setIsDeleteDialogOpen(true);
  };

  useEffect(() => {
    if (!isDeleteDialogOpen) {
      return;
    }

    const runValidation = async () => {
      setIsDeleteValidating(true);
      try {
        const result = await preCheckDeletion('schedule_entry', event.entry_id);
        setDeleteValidation(result);
      } catch (error) {
        console.error('Failed to validate schedule entry deletion:', error);
        setDeleteValidation({
          canDelete: false,
          code: 'VALIDATION_FAILED',
          message: t('events.errors.validateDeletion', {
            defaultValue: 'Failed to validate deletion. Please try again.',
          }),
          dependencies: [],
          alternatives: []
        });
      } finally {
        setIsDeleteValidating(false);
      }
    };

    void runValidation();
  }, [event.entry_id, isDeleteDialogOpen, t]);

  const handleConfirmDelete = async () => {
    setIsDeleteProcessing(true);
    try {
      const result = await onDelete();
      if (result.success) {
        setIsDeleteDialogOpen(false);
        setDeleteValidation(null);
      } else {
        setDeleteValidation(result);
      }
    } finally {
      setIsDeleteProcessing(false);
    }
  };

  const handleDeleteDialogClose = () => {
    setIsDeleteDialogOpen(false);
    setDeleteValidation(null);
    setIsDeleteValidating(false);
    setIsDeleteProcessing(false);
  };

  return (
    <div>
      <div
        ref={eventRef}
        className={`${bg} ${ink} p-1 shadow-md rounded absolute
        ${!isResizing ? hover : ''}
        ${isDragging ? 'opacity-70 shadow-lg' : ''}
        ${isResizing ? 'cursor-ew-resize pointer-events-none' : 'cursor-move'}`}
        style={{
          left: position.left,
          width: position.width,
          top: '0px',
          height: '100%',
          zIndex: isDragging ? 1000 : 50,
          pointerEvents: isDragging ? 'none' : 'auto'
        }}
        onMouseDown={onMouseDown}
        onMouseEnter={() => !isResizing && onMouseEnter()}
        onMouseLeave={() => !isResizing && onMouseLeave()}
        onClick={(e) => {
          if (!ENTRY_OWNED_WORK_ITEM_TYPES.has(event.work_item_type) &&
              !isDragging &&
              !isResizing &&
              !isRecentlyResized &&
              !(e.target as HTMLElement).closest('.resize-handle') &&
              !(e.target as HTMLElement).closest('.delete-button') &&
              !(e.target as HTMLElement).closest('.details-button') &&
              !(e.target as HTMLElement).closest('.dropdown-trigger') &&
              !isDropdownOpen &&
              !dropdownClosedRecentlyRef.current) {
            onClick();
          } else {
            e.stopPropagation();
          }
        }}
      >
        {/* Main flex container */}
        <div className="flex flex-col h-full w-full px-1 relative">
          {/* Buttons container */}
          <div className={`absolute ${isCompact ? 'top-0.5 right-0.5' : 'top-2 right-1'}`} style={{ zIndex: 100 }}>
            {/* Show individual buttons if not narrow */}
            {!isNarrow && (
              <div className={`flex ${compactClasses.buttonGap}`}>
              <Button
                id={`view-details-${event.entry_id}`}
                variant="icon"
                size="icon-bare"
                className={`${compactClasses.button} details-button`}
                onClick={(e) => {
                  if (!isResizing) {
                    e.stopPropagation();
                    onClick();
                    if (isRecentlyResized) {
                      setIsRecentlyResized(false);
                    }
                  }
                }}
                title={t('events.actions.viewDetails', { defaultValue: 'View details' })}
                onMouseDown={(e) => e.stopPropagation()}
              >
                <ExternalLink className={`${compactClasses.button} pointer-events-none`} />
              </Button>

              <Button
                id={`delete-entry-${event.entry_id}`}
                variant="icon"
                size="icon-bare"
                className={`${compactClasses.button} delete-button`}
                onClick={handleDeleteClick}
                title={t('events.actions.deleteScheduleEntry', { defaultValue: 'Delete schedule entry' })}
                onMouseDown={(e) => e.stopPropagation()}
              >
                <Trash className={`${compactClasses.button} pointer-events-none`} />
              </Button>
              </div>
            )}

            {/* Show dropdown menu if narrow */}
            {isNarrow && (
              <div>
              <DropdownMenu open={isDropdownOpen} onOpenChange={(open) => {
                setIsDropdownOpen(open);
                if (!open) {
                  // Mark that dropdown was just closed to prevent click-through
                  dropdownClosedRecentlyRef.current = true;
                  setTimeout(() => {
                    dropdownClosedRecentlyRef.current = false;
                  }, 100);
                }
              }}>
                <DropdownMenuTrigger asChild>
                  <Button
                    id={`more-options-${event.entry_id}`}
                    variant="icon"
                    size="icon-bare"
                    className={`${compactClasses.button} dropdown-trigger`}
                    onMouseDown={(e) => {
                      e.stopPropagation();
                      e.preventDefault();
                    }}
                    onClick={(e) => {
                      e.stopPropagation();
                      e.preventDefault();
                    }}
                  >
                    <MoreVertical className={`${compactClasses.button} pointer-events-none`} />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent
                  align="end"
                  className="w-32"
                  onCloseAutoFocus={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                  }}
                  onClick={(e) => {
                    e.stopPropagation();
                  }}
                >
                  <DropdownMenuItem
                    onClick={(e) => {
                      if (!isResizing) {
                        e.stopPropagation();
                        setIsDropdownOpen(false); // Close dropdown
                        onClick();
                        if (isRecentlyResized) {
                          setIsRecentlyResized(false);
                        }
                      }
                    }}
                  >
                    <ExternalLink className="w-4 h-4 mr-2" />
                    {t('events.actions.viewDetails', { defaultValue: 'View details' })}
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    onClick={(e) => {
                      e.stopPropagation();
                      setIsDropdownOpen(false); // Close dropdown
                      handleDeleteClick(e);
                    }}
                  >
                    <Trash className="w-4 h-4 mr-2" />
                    {t('events.actions.delete', { defaultValue: 'Delete' })}
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
              </div>
            )}
          </div>

          {/* Text container */}
          <div className={`flex flex-col justify-center items-start text-left overflow-hidden flex-grow min-w-0 ${isCompact ? 'pt-0.5 px-0.5' : 'pt-1.5 px-1'}`}>
            <div className={`font-bold ${compactClasses.textTitle} w-full overflow-hidden whitespace-nowrap text-ellipsis`}>{event.title.split(':')[0]}</div>
            {!isCompact && event.title.split(':')[1] && (
              <div className={`${compactClasses.textSubtitle} mt-0.5 w-full overflow-hidden whitespace-nowrap text-ellipsis`}>{event.title.split(':')[1]}</div>
            )}
          </div>
        </div>

        {/* Resize Handles - Remain absolutely positioned relative to the main container */}
        <div
          className="absolute top-0 bottom-0 left-0 w-1 bg-[rgb(var(--color-border-300))] cursor-ew-resize rounded-l resize-handle"
          style={{ zIndex: 150 }}
          onMouseDown={(e) => {
            e.stopPropagation();
            e.preventDefault();
            setIsRecentlyResized(true);
            onResizeStart(e, 'left');
          }}
          onClick={(e) => {
            e.stopPropagation();
            e.preventDefault();
          }}
        ></div>
        <div
          className="absolute top-0 bottom-0 right-0 w-1 bg-[rgb(var(--color-border-300))] cursor-ew-resize rounded-r resize-handle"
          style={{ zIndex: 150 }} // Ensure handles are above buttons
          onMouseDown={(e) => {
            e.stopPropagation();
            e.preventDefault();
            setIsRecentlyResized(true);
            onResizeStart(e, 'right');
          }}
          onClick={(e) => {
            e.stopPropagation();
            e.preventDefault();
          }}
        ></div>
      </div>

      <DeleteEntityDialog
        id={`delete-schedule-${event.entry_id}`}
        isOpen={isDeleteDialogOpen}
        onClose={handleDeleteDialogClose}
        onConfirmDelete={handleConfirmDelete}
        entityName={event.title || t('events.fallbacks.thisScheduleEntry', { defaultValue: 'this schedule entry' })}
        validationResult={deleteValidation}
        isValidating={isDeleteValidating}
        isDeleting={isDeleteProcessing}
      />
    </div>
  );
};

export default ScheduleEvent;
