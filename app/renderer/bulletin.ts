import { mount } from 'svelte';
import Bulletin from './islands/bulletin/Bulletin.svelte';

const target = document.getElementById('bulletin-app');
if (target) mount(Bulletin, { target });
