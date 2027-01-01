'use client';

import React, { useState } from 'react';
import { Button } from '@alga-psa/ui/components/Button';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { ChevronRight, ChevronDown, Folder, FolderOpen, Tag } from 'lucide-react';

interface Category {
  id: string;
  name: string;
  parent_id?: string | null;
  children?: Category[];
}

interface KBCategoryTreeProps {
  categories: Category[];
  selectedCategoryId?: string | null;
  onSelectCategory?: (categoryId: string | null) => void;
  showAllOption?: boolean;
  className?: string;
}

interface CategoryNodeProps {
  category: Category;
  level: number;
  selectedCategoryId?: string | null;
  onSelectCategory?: (categoryId: string | null) => void;
}

function CategoryNode({
  category,
  level,
  selectedCategoryId,
  onSelectCategory,
}: CategoryNodeProps) {
  const [isExpanded, setIsExpanded] = useState(true);
  const hasChildren = category.children && category.children.length > 0;
  const isSelected = selectedCategoryId === category.id;

  return (
    <div>
      <div
        className={`flex items-center gap-toolbar py-list-row px-inset-x rounded cursor-pointer transition-colors ${
          isSelected
            ? 'bg-primary/10 text-primary'
            : 'hover:bg-gray-100 dark:hover:bg-[rgb(var(--color-border-100))]'
        }`}
        style={{ paddingLeft: `${level * 16 + 8}px` }}
        onClick={() => onSelectCategory?.(category.id)}
      >
        {hasChildren ? (
          <Button
            id={`kb-category-toggle-${category.id}`}
            onClick={(e) => {
              e.stopPropagation();
              setIsExpanded(!isExpanded);
            }}
            variant="ghost"
            size="icon-xs"
          >
            {isExpanded ? (
              <ChevronDown className="w-3.5 h-3.5 text-muted-foreground" />
            ) : (
              <ChevronRight className="w-3.5 h-3.5 text-muted-foreground" />
            )}
          </Button>
        ) : (
          <span className="w-control-xs shrink-0" />
        )}
        {isExpanded && hasChildren ? (
          <FolderOpen className="w-4 h-4 text-amber-500" />
        ) : hasChildren ? (
          <Folder className="w-4 h-4 text-amber-500" />
        ) : (
          <Tag className="w-4 h-4 text-gray-400" />
        )}
        <span className={`text-sm ${isSelected ? 'font-medium' : ''}`}>
          {category.name}
        </span>
      </div>

      {hasChildren && isExpanded && (
        <div>
          {category.children!.map((child) => (
            <CategoryNode
              key={child.id}
              category={child}
              level={level + 1}
              selectedCategoryId={selectedCategoryId}
              onSelectCategory={onSelectCategory}
            />
          ))}
        </div>
      )}
    </div>
  );
}

export default function KBCategoryTree({
  categories,
  selectedCategoryId,
  onSelectCategory,
  showAllOption = true,
  className = '',
}: KBCategoryTreeProps) {
  const { t } = useTranslation('msp/knowledge-base');

  // Build tree structure from flat list
  const buildTree = (items: Category[]): Category[] => {
    const map = new Map<string, Category>();
    const roots: Category[] = [];

    // First pass: create a map of all items
    items.forEach((item) => {
      map.set(item.id, { ...item, children: [] });
    });

    // Second pass: build the tree
    items.forEach((item) => {
      const node = map.get(item.id)!;
      if (item.parent_id && map.has(item.parent_id)) {
        const parent = map.get(item.parent_id)!;
        parent.children = parent.children || [];
        parent.children.push(node);
      } else {
        roots.push(node);
      }
    });

    return roots;
  };

  const tree = buildTree(categories);

  return (
    <div className={`space-y-fact ${className}`}>
      {showAllOption && (
        <div
          className={`flex items-center gap-toolbar py-list-row px-inset-x rounded cursor-pointer transition-colors ${
            selectedCategoryId === null
              ? 'bg-primary/10 text-primary'
              : 'hover:bg-gray-100 dark:hover:bg-[rgb(var(--color-border-100))]'
          }`}
          onClick={() => onSelectCategory?.(null)}
        >
          <span className="w-control-xs shrink-0" />
          <Folder className="w-4 h-4 text-gray-400" />
          <span className={`text-sm ${selectedCategoryId === null ? 'font-medium' : ''}`}>
            {t('categoryTree.allCategories', { defaultValue: 'All categories' })}
          </span>
        </div>
      )}

      {tree.map((category) => (
        <CategoryNode
          key={category.id}
          category={category}
          level={0}
          selectedCategoryId={selectedCategoryId}
          onSelectCategory={onSelectCategory}
        />
      ))}

      {categories.length === 0 && (
        <p className="text-sm text-muted-foreground text-center py-empty">
          {t('categoryTree.empty', { defaultValue: 'No categories defined' })}
        </p>
      )}
    </div>
  );
}
