'use client';

import React from 'react';
import { useRouter } from 'next/navigation';
import BackNav from '@alga-psa/ui/components/BackNav';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import type { IProject } from '@alga-psa/types';
import ProjectDetailView from './ProjectDetailView';

interface ProjectDetailsContainerProps {
  project: IProject;
}

export default function ProjectDetailsContainer({ project }: ProjectDetailsContainerProps) {
  const router = useRouter();
  const { t } = useTranslation('features/projects');

  const handleBack = () => {
    router.push('/client-portal/projects');
  };

  if (!project || !project.project_id) {
    return (
      <div id="project-invalid-data" className="p-4 bg-destructive/10 border border-destructive/30 rounded-lg">
        <p className="text-destructive">{t('invalidProjectData', 'Invalid project data')}</p>
      </div>
    );
  }

  return (
    <div className="w-full">
      <ProjectDetailView
        project={project}
        back={<BackNav id="back-to-projects-button" onBack={handleBack} backTo="projects" />}
      />
    </div>
  );
}

