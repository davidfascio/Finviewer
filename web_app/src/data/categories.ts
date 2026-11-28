import rawCategories from '../../../config/categories.json';
import type {
  CategoriesConfig,
  CategoryDefinition,
  SubcategoryDefinition,
} from '../types/finanzas';

export const categoriesConfig = rawCategories as unknown as CategoriesConfig;

export const categoryById: Record<string, CategoryDefinition> = Object.fromEntries(
  categoriesConfig.categories.map((category) => [category.id, category]),
);

export const subcategoryByKey: Record<string, SubcategoryDefinition> = {};
for (const category of categoriesConfig.categories) {
  for (const sub of category.subcategories) {
    subcategoryByKey[`${category.id}::${sub.id}`] = sub;
  }
}

export function getCategoryLabel(categoryId: string): string {
  return categoryById[categoryId]?.label ?? categoryId;
}

export function getCategoryColor(categoryId: string): string {
  return categoryById[categoryId]?.color ?? '#64748b';
}

export function getSubcategoryLabel(categoryId: string, subcategoryId: string): string {
  return subcategoryByKey[`${categoryId}::${subcategoryId}`]?.label ?? subcategoryId;
}
