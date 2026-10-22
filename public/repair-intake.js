(()=>{
 const radios=[...document.querySelectorAll('[name="return_shipping_method"]')],address=document.getElementById('return_address_field'),wrap=document.getElementById('return_address_wrap'),drop=document.getElementById('return_dropoff_fields');
 function sync(){const method=radios.find(r=>r.checked)?.value||'standard',pickup=method==='pickup';wrap.hidden=pickup;address.required=!pickup;drop.classList.toggle('hidden',method!=='dropoff');}
 radios.forEach(r=>r.addEventListener('change',sync));sync();
})();
