'use client';

import React from 'react';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '../Card';
import { Package, Tag, Building, User, Calendar, FileText } from 'lucide-react';

interface AssetFormSkeletonProps {
  title?: string;
  isEdit?: boolean;
}

const AssetFormSkeleton = ({ 
  isEdit = false
}: AssetFormSkeletonProps) => {
  const { t } = useTranslation('msp/assets');

  return (
    <div className="animate-pulse space-y-field">
      {/* Header */}
      <Card>
        <CardHeader>
          <div className="flex items-center space-x-3">
            <Package className="h-8 w-8 text-gray-300" />
            <div>
              <CardTitle className="flex items-center">
                <span className="block h-7 skeleton-fill rounded w-40" />
              </CardTitle>
              <CardDescription>
                <span className="block h-4 skeleton-fill rounded w-64 mt-1" />
              </CardDescription>
            </div>
          </div>
        </CardHeader>
      </Card>

      {/* Main Form */}
      <Card>
        <CardHeader>
          <div className="flex items-center justify-between">
            <div>
              <CardTitle>
                <span className="block h-6 skeleton-fill rounded w-32" />
              </CardTitle>
              <CardDescription>
                <span className="block h-4 skeleton-fill rounded w-48 mt-1" />
              </CardDescription>
            </div>
            <div className="flex space-x-2">
              <div className="h-control skeleton-fill rounded w-20"></div>
              {isEdit && <div className="h-control bg-red-200 rounded w-20"></div>}
              <div className="h-control skeleton-fill-strong rounded w-24"></div>
            </div>
          </div>
        </CardHeader>
        
        <CardContent className="space-y-3">
          {/* Basic Information */}
          <div className="grid grid-cols-1 md:grid-cols-2 gap-x-field gap-y-field">
            <div className="space-y-3">
              <div className="space-y-2">
                <div className="flex items-center space-x-2">
                  <Tag className="h-4 w-4 text-gray-300" />
                  <div className="h-4 skeleton-fill rounded w-20"></div>
                </div>
                <div className="h-control skeleton-fill rounded w-full"></div>
              </div>
              
              <div className="space-y-2">
                <div className="h-4 skeleton-fill rounded w-24"></div>
                <div className="h-control skeleton-fill rounded w-full"></div>
              </div>
              
              <div className="space-y-2">
                <div className="h-4 skeleton-fill rounded w-16"></div>
                <div className="h-control skeleton-fill rounded w-full"></div>
              </div>
              
              <div className="space-y-2">
                <div className="h-4 skeleton-fill rounded w-20"></div>
                <div className="h-control skeleton-fill rounded w-full"></div>
              </div>
            </div>
            
            <div className="space-y-3">
              <div className="space-y-2">
                <div className="flex items-center space-x-2">
                  <Building className="h-4 w-4 text-gray-300" />
                  <div className="h-4 skeleton-fill rounded w-16"></div>
                </div>
                <div className="h-control skeleton-fill rounded w-full"></div>
              </div>
              
              <div className="space-y-2">
                <div className="flex items-center space-x-2">
                  <User className="h-4 w-4 text-gray-300" />
                  <div className="h-4 skeleton-fill rounded w-18"></div>
                </div>
                <div className="h-control skeleton-fill rounded w-full"></div>
              </div>
              
              <div className="space-y-2">
                <div className="flex items-center space-x-2">
                  <Calendar className="h-4 w-4 text-gray-300" />
                  <div className="h-4 skeleton-fill rounded w-24"></div>
                </div>
                <div className="h-control skeleton-fill rounded w-full"></div>
              </div>
              
              <div className="space-y-2">
                <div className="h-4 skeleton-fill rounded w-16"></div>
                <div className="h-control skeleton-fill rounded w-full"></div>
              </div>
            </div>
          </div>
          
          {/* Description Section */}
          <div className="space-y-3">
            <div className="flex items-center space-x-2">
              <FileText className="h-5 w-5 text-gray-300" />
              <div className="h-5 skeleton-fill rounded w-28"></div>
            </div>
            <div className="h-24 skeleton-fill rounded w-full"></div>
          </div>
          
          {/* Asset Categories and Tags */}
          <div className="grid grid-cols-1 md:grid-cols-2 gap-x-field gap-y-field">
            <div className="space-y-3">
              <div className="h-5 skeleton-fill rounded w-20"></div>
              <div className="space-y-2">
                {Array.from({ length: 3 }, (_, i) => (
                  <div key={i} className="flex items-center space-x-2 p-2 border rounded">
                    <div className="h-4 w-4 skeleton-fill rounded"></div>
                    <div className="h-4 skeleton-fill rounded flex-1"></div>
                    <div className="h-6 skeleton-fill rounded w-6"></div>
                  </div>
                ))}
              </div>
            </div>
            
            <div className="space-y-3">
              <div className="h-5 skeleton-fill rounded w-24"></div>
              <div className="flex flex-wrap gap-2">
                {Array.from({ length: 4 }, (_, i) => (
                  <div key={i} className="h-6 bg-info/15 rounded-full px-3 py-1">
                    <div className="h-3 skeleton-fill-strong rounded w-12"></div>
                  </div>
                ))}
              </div>
            </div>
          </div>
          
          {/* Asset Status and Warranty */}
          <div className="grid grid-cols-1 md:grid-cols-3 gap-field">
            <div className="space-y-2">
              <div className="h-4 skeleton-fill rounded w-16"></div>
              <div className="h-6 bg-success/15 rounded w-20 px-2 py-1">
                <div className="h-3 skeleton-fill-strong rounded w-12"></div>
              </div>
            </div>
            
            <div className="space-y-2">
              <div className="h-4 skeleton-fill rounded w-20"></div>
              <div className="h-6 skeleton-fill rounded w-24"></div>
            </div>
            
            <div className="space-y-2">
              <div className="h-4 skeleton-fill rounded w-18"></div>
              <div className="h-6 skeleton-fill rounded w-28"></div>
            </div>
          </div>
          
          {/* Loading indicator */}
          <div className="flex items-center justify-center py-8">
            <div className="text-center">
              <div className="inline-block animate-spin rounded-full h-8 w-8 border-b-2 border-blue-600 mb-4"></div>
              <p className="text-gray-500">{t('skeletons.assetForm.loading')}</p>
            </div>
          </div>
        </CardContent>
      </Card>
    </div>
  );
};

export default AssetFormSkeleton;
