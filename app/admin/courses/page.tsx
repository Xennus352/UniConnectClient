'use client';

import PageLayout from '@/components/shared/PageLayout';
import CoursesSection from '@/components/admin/CoursesSection';

export default function CoursesPage() {
  return (
    <PageLayout role="admin">
      <CoursesSection />
    </PageLayout>
  );
}
